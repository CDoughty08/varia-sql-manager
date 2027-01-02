using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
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

namespace Varia.SsisHost.Tests;

internal static class DataViewerTapChecks
{
    private const string Format8NestedSortedPackageXml = @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts""
  DTS:ExecutableType=""Microsoft.Package""
  DTS:DTSID=""{11111111-1111-1111-1111-111111111111}""
  DTS:ObjectName=""SalesPipeline""
  DTS:refId=""Package""
  DTS:ProtectionLevel=""0"">
  <DTS:Executables>
    <DTS:Executable
      DTS:ExecutableType=""STOCK:FORLOOP""
      DTS:DTSID=""{22222222-2222-2222-2222-222222222222}""
      DTS:ObjectName=""Batch Loop""
      DTS:refId=""Package\Batch Loop"">
      <DTS:Executables>
        <DTS:Executable
          DTS:ExecutableType=""Microsoft.Pipeline""
          DTS:DTSID=""{33333333-3333-3333-3333-333333333333}""
          DTS:ObjectName=""Load Orders""
          DTS:refId=""Package\Batch Loop\Load Orders"">
          <DTS:ObjectData>
            <pipeline version=""1"">
              <components>
                <component refId=""Package\Batch Loop\Load Orders\Sorted Source"" componentClassID=""Microsoft.OLEDBSource"" name=""Sorted Source"">
                  <outputs>
                    <output refId=""Package\Batch Loop\Load Orders\Sorted Source.Outputs[OLE DB Source Output]"" name=""OLE DB Source Output"" isSorted=""true"">
                      <outputColumns>
                        <outputColumn refId=""Package\Batch Loop\Load Orders\Sorted Source.Outputs[OLE DB Source Output].Columns[OrderId]"" lineageId=""Package\Batch Loop\Load Orders\Sorted Source.Outputs[OLE DB Source Output].Columns[OrderId]"" name=""OrderId"" sortKeyPosition=""1"" dataType=""i4"" />
                        <outputColumn refId=""Package\Batch Loop\Load Orders\Sorted Source.Outputs[OLE DB Source Output].Columns[Amount]"" lineageId=""Package\Batch Loop\Load Orders\Sorted Source.Outputs[OLE DB Source Output].Columns[Amount]"" name=""Amount"" dataType=""numeric"" />
                      </outputColumns>
                    </output>
                  </outputs>
                </component>
                <component refId=""Package\Batch Loop\Load Orders\Merge Join Dest"" componentClassID=""Microsoft.OLEDBDestination"" name=""Merge Join Dest"">
                  <inputs>
                    <input refId=""Package\Batch Loop\Load Orders\Merge Join Dest.Inputs[OLE DB Destination Input]"" name=""OLE DB Destination Input"">
                      <inputColumns>
                        <inputColumn cachedName=""OrderId"" lineageId=""Package\Batch Loop\Load Orders\Sorted Source.Outputs[OLE DB Source Output].Columns[OrderId]"" />
                        <inputColumn cachedName=""Amount"" lineageId=""Package\Batch Loop\Load Orders\Sorted Source.Outputs[OLE DB Source Output].Columns[Amount]"" />
                      </inputColumns>
                    </input>
                  </inputs>
                </component>
              </components>
              <paths>
                <path refId=""Package\Batch Loop\Load Orders.Paths[OLE DB Source Output]"" name=""OLE DB Source Output"" startId=""Package\Batch Loop\Load Orders\Sorted Source.Outputs[OLE DB Source Output]"" endId=""Package\Batch Loop\Load Orders\Merge Join Dest.Inputs[OLE DB Destination Input]"" />
              </paths>
            </pipeline>
          </DTS:ObjectData>
        </DTS:Executable>
      </DTS:Executables>
    </DTS:Executable>
  </DTS:Executables>
</DTS:Executable>";

    private const string LegacyIntegerIdPackageXml = @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts"">
  <DTS:Property DTS:Name=""DTSID"">{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}</DTS:Property>
  <DTS:Property DTS:Name=""ObjectName"">LegacyPkg</DTS:Property>
  <DTS:Executable>
    <DTS:Property DTS:Name=""DTSID"">{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}</DTS:Property>
    <DTS:Property DTS:Name=""ObjectName"">Legacy Data Flow</DTS:Property>
    <DTS:ObjectData>
      <pipeline id=""0"" version=""1"">
        <components>
          <component id=""10"" componentClassID=""Microsoft.OLEDBSource"" name=""LegacySrc"">
            <outputs>
              <output id=""11"" name=""SrcOut"" isSorted=""true"">
                <outputColumns>
                  <outputColumn id=""12"" lineageId=""12"" name=""Id"" sortKeyPosition=""1"" dataType=""i4"" />
                </outputColumns>
              </output>
            </outputs>
          </component>
          <component id=""20"" componentClassID=""Microsoft.OLEDBDestination"" name=""LegacyDst"">
            <inputs>
              <input id=""21"" name=""DstIn"">
                <inputColumns>
                  <inputColumn id=""22"" lineageId=""12"" cachedName=""Id"" />
                </inputColumns>
              </input>
            </inputs>
          </component>
        </components>
        <paths>
          <path id=""30"" name=""LegacyPath"" startId=""11"" endId=""21"" />
        </paths>
      </pipeline>
    </DTS:ObjectData>
  </DTS:Executable>
</DTS:Executable>";

    private const string EncryptAllPackageXml = @"<?xml version=""1.0""?>
<EncryptedData xmlns=""http://www.w3.org/2001/04/xmlenc#"" Type=""http://www.w3.org/2001/04/xmlenc#Element"" DTS:Salt=""abc123"" xmlns:DTS=""www.microsoft.com/SqlServer/Dts"">
  <CipherData><CipherValue>AAAA</CipherValue></CipherData>
</EncryptedData>";

    public static void Run(Action<bool, string> check, Action<Action, string> checkThrows)
    {
        CheckFormat8AndLegacyXmlTapSplicing(check);
        CheckProjectArchiveIspacTapSplicingAndUserKeyFailClosed(check, checkThrows);
        CheckEncryptAllPackageFailClosedAndDecryptReserialize(check);
        CheckDynamicPipelineComponentAndBufferLookup(check);
        CheckDtsEventsBridgeAliasAndLoopIterations(check);
        CheckNativePathTotals(check);
        CheckDeadlockProofBackpressureAndBounds(check);
        CheckSensitiveWireChunkingAndProtocolZeroing(check);
        CheckViewerControlHandler(check);
        CheckOptionalLiveManagedDts17Sanity(check);
    }

    private static void CheckFormat8AndLegacyXmlTapSplicing(Action<bool, string> check)
    {
        var userType = "Varia.SsisHost.DataViewerTap.VariaDataViewerTapComponent, TestAsm";
        var spec = new DataViewerTapSpec(
            viewerId: "dv-1",
            taskId: "{33333333-3333-3333-3333-333333333333}",
            pathId: @"Package\Batch Loop\Load Orders.Paths[OLE DB Source Output]",
            pathName: "OLE DB Source Output");

        var result = DataViewerTapInjector.InjectIntoPackageXml(Format8NestedSortedPackageXml, new[] { spec }, userType);
        check(result.Taps.Count == 1, "Injected 1 tap into nested ForLoop Data Flow task");
        var tap = result.Taps[0];
        check(tap.TapComponentName == "VariaTap_1", "Named tap component VariaTap_1");
        check(tap.PreservedIsSorted, "Detected upstream isSorted='true'");
        check(tap.SourceComponentName == "Sorted Source" && tap.DestComponentName == "Merge Join Dest", "Captured source and destination component names");

        var doc = new XmlDocument { XmlResolver = null };
        doc.LoadXml(result.PatchedXml);

        var tapComp = doc.SelectSingleNode("//component[@name='VariaTap_1']") as XmlElement;
        check(tapComp is not null, "Patched XML contains VariaTap_1 component");
        check(tapComp!.GetAttribute("componentClassID") == "Microsoft.ManagedComponentHost", "Tap component uses Microsoft.ManagedComponentHost");

        var userTypeProp = tapComp.SelectSingleNode("properties/property[@name='UserComponentTypeName']") as XmlElement;
        var viewerIdProp = tapComp.SelectSingleNode("properties/property[@name='TapViewerId']") as XmlElement;
        check(userTypeProp?.InnerText == userType, "UserComponentTypeName property matches dynamic component type");
        check(viewerIdProp?.InnerText == "dv-1", "TapViewerId property matches spec");

        var tapInput = tapComp.SelectSingleNode("inputs/input") as XmlElement;
        var tapOutput = tapComp.SelectSingleNode("outputs/output") as XmlElement;
        check(tapInput is not null && tapOutput is not null, "Tap has input and output elements");
        check(tapOutput!.GetAttribute("synchronousInputId") == tapInput!.GetAttribute("refId"), "Tap output synchronousInputId points to tap input refId");
        check(tapOutput.GetAttribute("isSorted") == "true", "Tap output preserves isSorted='true'");
        check(tapOutput.SelectNodes("outputColumns/outputColumn")?.Count == 0, "Tap output does not duplicate sortKeyPosition outputColumns");

        // Original path rewritten in place (downstream mapping untouched!), plus new upstream path.
        var origPath = doc.SelectSingleNode("//path[@name='OLE DB Source Output']") as XmlElement;
        var newPath = doc.SelectSingleNode("//path[@name='VariaTapPath_1']") as XmlElement;
        check(origPath is not null && origPath.GetAttribute("startId") == tapOutput.GetAttribute("refId"), "Original path startId rewritten to tap output");
        check(origPath!.GetAttribute("endId") == @"Package\Batch Loop\Load Orders\Merge Join Dest.Inputs[OLE DB Destination Input]", "Original path endId preserved intact");
        check(newPath is not null && newPath.GetAttribute("startId") == @"Package\Batch Loop\Load Orders\Sorted Source.Outputs[OLE DB Source Output]" && newPath.GetAttribute("endId") == tapInput.GetAttribute("refId"), "Appended upstream Source -> Tap path");

        // Downstream inputColumns untouched (zero detachment).
        var destCols = doc.SelectNodes("//component[@name='Merge Join Dest']/inputs/input/inputColumns/inputColumn");
        check(destCols is not null && destCols.Count == 2, "Downstream destination keeps 100% of inputColumn mappings");

        // Legacy integer ID convention splicing.
        var legacySpec = new DataViewerTapSpec(
            viewerId: "dv-legacy",
            taskId: "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}",
            pathId: "30",
            pathName: "LegacyPath");
        var legacyResult = DataViewerTapInjector.InjectIntoPackageXml(LegacyIntegerIdPackageXml, new[] { legacySpec }, userType);
        var legacyDoc = new XmlDocument { XmlResolver = null };
        legacyDoc.LoadXml(legacyResult.PatchedXml);
        var legacyTapOut = legacyDoc.SelectSingleNode("//component[@name='VariaTap_1']/outputs/output") as XmlElement;
        var legacyTapIn = legacyDoc.SelectSingleNode("//component[@name='VariaTap_1']/inputs/input") as XmlElement;
        check(legacyTapOut is not null && int.TryParse(legacyTapOut.GetAttribute("synchronousInputId"), out _), "Legacy pipeline tap uses integer synchronousInputId");
        check(legacyTapOut!.GetAttribute("synchronousInputId") == legacyTapIn!.GetAttribute("id"), "Legacy synchronousInputId matches tap input integer id");
        check(legacyTapOut.GetAttribute("isSorted") == "true", "Legacy pipeline tap preserves isSorted='true'");
        var legacyOrigPath = legacyDoc.SelectSingleNode("//path[@id='30']") as XmlElement;
        check(legacyOrigPath!.GetAttribute("startId") == legacyTapOut.GetAttribute("id"), "Legacy path startId rewritten to tap output integer id");
    }

    private static void CheckProjectArchiveIspacTapSplicingAndUserKeyFailClosed(Action<bool, string> check, Action<Action, string> checkThrows)
    {
        byte[] BuildIspac(string manifestProtLevel, string pkgXml)
        {
            using var ms = new MemoryStream();
            using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
            {
                using (var sw = new StreamWriter(zip.CreateEntry("@Project.manifest").Open(), new UTF8Encoding(false)))
                    sw.Write($"<SSIS:Project xmlns:SSIS=\"www.microsoft.com/SqlServer/SSIS\" SSIS:ProtectionLevel=\"{manifestProtLevel}\"><SSIS:Properties><SSIS:Property SSIS:Name=\"Name\">Proj</SSIS:Property></SSIS:Properties></SSIS:Project>");
                using (var sw = new StreamWriter(zip.CreateEntry("Project.params").Open(), new UTF8Encoding(false)))
                    sw.Write("<SSIS:Parameters xmlns:SSIS=\"www.microsoft.com/SqlServer/SSIS\" />");
                using (var sw = new StreamWriter(zip.CreateEntry("SalesPipeline.dtsx").Open(), new UTF8Encoding(false)))
                    sw.Write(pkgXml);
            }
            return ms.ToArray();
        }

        // 1. Clean ServerStorage .ispac splices target .dtsx entry strictly in memory while preserving siblings.
        var cleanIspac = BuildIspac("5", Format8NestedSortedPackageXml);
        var pathIndex = DataViewerTapInjector.ReadPipelinePaths(null, cleanIspac, cleanIspac.Length, "SalesPipeline.dtsx");
        check(pathIndex.ToDestination("33333333-3333-3333-3333-333333333333", null, null, "Merge Join Dest")?.Id
            == @"Package\Batch Loop\Load Orders.Paths[OLE DB Source Output]", "The project stream resolves the original path in the selected package");
        var spec = new DataViewerTapSpec("dv-proj", "{33333333-3333-3333-3333-333333333333}", @"Package\Batch Loop\Load Orders.Paths[OLE DB Source Output]", "OLE DB Source Output");
        var (patchedBytes, result) = DataViewerTapInjector.InjectIntoProjectArchive(cleanIspac, cleanIspac.Length, "SalesPipeline.dtsx", new[] { spec }, "TapType, Asm");
        try
        {
            check(result.Taps.Count == 1 && patchedBytes.Length > cleanIspac.Length, "In-memory .ispac zip patching succeeded");
            using var verifyZip = new ZipArchive(new MemoryStream(patchedBytes, writable: false), ZipArchiveMode.Read);
            check(verifyZip.GetEntry("@Project.manifest") is not null && verifyZip.GetEntry("Project.params") is not null, "Patched .ispac preserves @Project.manifest and Project.params");
            using var sr = new StreamReader(verifyZip.GetEntry("SalesPipeline.dtsx")!.Open(), Encoding.UTF8);
            var patchedPkg = sr.ReadToEnd();
            check(patchedPkg.Contains("VariaTap_1") && patchedPkg.Contains("dv-proj"), "Patched .ispac target .dtsx contains VariaTap_1 and TapViewerId");
        }
        finally
        {
            SecureBuffer.Zero(patchedBytes);
        }
        check(patchedBytes.All(b => b == 0), "Patched .ispac bytes zeroed cleanly via SecureBuffer.Zero");

        // 2. ExecutionRunHandler reuses PR 7G UserKey (1/4) fail-closed check on kind == "project".
        var userKeyIspac = BuildIspac("1", Format8NestedSortedPackageXml);
        using var store = new StageStore();
        using var registry = new ExecutionRegistry();
        var mockAsm = SyntheticManagedDtsBuilder.BuildAssembly();
        var runHandler = new ExecutionRunHandler(store, new RuntimeAssemblyLoader(new MockTapDtsLocator(mockAsm)), new DynamicAdapterEmitter("Varia.SsisHost.Tests.TapUserKey"), registry);
        var stageId = store.Begin("project", userKeyIspac.Length, 1, "16.0");
        store.AddChunk(stageId, 0, userKeyIspac);
        store.Commit(stageId, null);

        using var ctx = new RequestContext(101, ExecutionRunHandler.MethodName, 10_000);
        try
        {
            runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["runId"] = "proj-userkey-fail",
                ["kind"] = "project",
                ["scope"] = "package",
                ["stageId"] = stageId,
                ["packageEntryName"] = "SalesPipeline.dtsx",
                ["targetBand"] = "16.0"
            }, ctx).GetAwaiter().GetResult();
            check(false, "Expected ExecutionRunHandler to fail closed on UserKey .ispac");
        }
        catch (RequestException ex)
        {
            check(ex.Code == "SSIS_UNSUPPORTED_PROTECTION_LEVEL", $"ExecutionRunHandler failed closed on UserKey .ispac with {ex.Code}");
        }
    }

    private static void CheckEncryptAllPackageFailClosedAndDecryptReserialize(Action<bool, string> check)
    {
        var spec = new DataViewerTapSpec("dv-enc", "{33333333-3333-3333-3333-333333333333}", @"Package\Batch Loop\Load Orders.Paths[OLE DB Source Output]", "OLE DB Source Output");

        // Without decrypt callback, fails closed with SSIS_TAP_ENCRYPTED_PACKAGE.
        try
        {
            DataViewerTapInjector.InjectIntoPackageXml(EncryptAllPackageXml, new[] { spec }, "TapType, Asm");
            check(false, "Expected SSIS_TAP_ENCRYPTED_PACKAGE on EncryptAllWithPassword root <EncryptedData>");
        }
        catch (RequestException ex)
        {
            check(ex.Code == "SSIS_TAP_ENCRYPTED_PACKAGE", $"EncryptAllWithPassword failed closed with {ex.Code}");
        }

        // With in-memory decrypt-reserialize callback, succeeds cleanly.
        var decryptedRes = DataViewerTapInjector.InjectIntoPackageXml(
            EncryptAllPackageXml,
            new[] { spec },
            "TapType, Asm",
            decryptEncryptAllXml: _ => Format8NestedSortedPackageXml);
        check(decryptedRes.Taps.Count == 1 && decryptedRes.PatchedXml.Contains("VariaTap_1"), "Decrypt-reserialize callback enables tap splicing on EncryptAllWithPassword");
    }

    private static void CheckDynamicPipelineComponentAndBufferLookup(Action<bool, string> check)
    {
        var mockPipelineAsm = SyntheticPipelineHostBuilder.BuildAssembly();
        ResolveEventHandler mockResolver = (_, args) =>
        {
            var requested = new AssemblyName(args.Name).Name;
            return string.Equals(requested, mockPipelineAsm.GetName().Name, StringComparison.OrdinalIgnoreCase)
                ? mockPipelineAsm
                : null;
        };
        AppDomain.CurrentDomain.AssemblyResolve += mockResolver;
        try
        {
        var binding = DataViewerTapRuntime.EnsureTapComponentType(mockPipelineAsm, "16.0");

        // 1. Type.GetType(UserComponentTypeName, true) resolves via AppDomain.CurrentDomain.AssemblyResolve without GAC!
        var resolved = Type.GetType(binding.UserComponentTypeName, throwOnError: true);
        check(resolved == binding.ComponentType, "Type.GetType(UserComponentTypeName, true) resolves dynamic tap via AssemblyResolve");

        // 2. Public parameterless constructor & [DtsPipelineComponent(DisplayName = "Varia Data Tap", ComponentType = ComponentType.Transform)]
        var ctor = resolved!.GetConstructor(Type.EmptyTypes);
        check(ctor is not null && ctor.IsPublic, "Dynamic tap exposes public parameterless constructor");
        var attr = resolved.GetCustomAttributes(inherit: false).FirstOrDefault(a => a.GetType().Name == "DtsPipelineComponentAttribute");
        check(attr is not null, "Dynamic tap is decorated with [DtsPipelineComponent]");
        check((string?)attr!.GetType().GetProperty("DisplayName")?.GetValue(attr) == "Varia Data Tap", "[DtsPipelineComponent] DisplayName is 'Varia Data Tap'");
        check(string.Equals(attr.GetType().GetProperty("ComponentType")?.GetValue(attr)?.ToString(), "Transform", StringComparison.OrdinalIgnoreCase), "[DtsPipelineComponent] ComponentType is Transform");

        // 3. PreExecute -> BufferManager.FindColumnByLineageID(input.Buffer, lineageId) + ProcessInput -> viewerMeta & viewerBatch.
        var emittedEvents = new ConcurrentQueue<(Dictionary<string, object?> Payload, bool Droppable, bool Sensitive)>();
        var spec = new DataViewerTapSpec("dv-dyn-1", "DFT_1", "Path_1", "Source -> Dest");
        using var cts = new CancellationTokenSource();
        DataViewerSessionRegistry.RegisterRun("run-dyn", new[] { spec }, cts.Token, (val, drop, sens) =>
        {
            if (val is Dictionary<string, object?> map) emittedEvents.Enqueue((map, drop, sens));
        });

        try
        {
            var instance = Activator.CreateInstance(resolved)!;
            var meta = new MockComponentMetaData("dv-dyn-1", bufferId: 77, new[]
            {
                new MockVirtualColumn("OrderId", lineageId: 101, "DT_I4"),
                new MockVirtualColumn("Customer", lineageId: 102, "DT_WSTR"),
                new MockVirtualColumn("UnusedCol", lineageId: 103, "DT_WSTR"), // optimized out (-1)
                new MockVirtualColumn("RawBlob", lineageId: 104, "DT_IMAGE")
            });
            var bm = new MockBufferManager(expectedBufferId: 77, new Dictionary<int, int>
            {
                [101] = 0,
                [102] = 1,
                [103] = -1, // SSIS engine optimized out
                [104] = 2
            });

            resolved.GetProperty("ComponentMetaData")!.SetValue(instance, meta);
            resolved.GetProperty("BufferManager")!.SetValue(instance, bm);

            resolved.GetMethod("PreExecute")!.Invoke(instance, null);
            check(bm.CallCount == 4, "BufferManager.FindColumnByLineageID(input.Buffer, lineageId) called for every column");

            var mockBuffer = new MockPipelineBuffer(new object?[][]
            {
                new object?[] { 1001, "Contoso", new byte[] { 0xDE, 0xAD, 0xBE, 0xEF } },
                new object?[] { 1002, null, new byte[] { 0x01, 0x02 } }
            }, endOfRowset: true);

            resolved.GetMethod("ProcessInput")!.Invoke(instance, new object[] { 1, mockBuffer });
            resolved.GetMethod("PostExecute")!.Invoke(instance, null);

            var all = emittedEvents.ToArray();
            var metaEv = all.FirstOrDefault(e => (string?)e.Payload["type"] == "execution.viewerMeta");
            check(metaEv.Payload is not null, "Emitted execution.viewerMeta on PreExecute");
            check((long?)metaEv.Payload!["optimizedOutCount"] == 1L, "Detected 1 optimized-out column (-1 from FindColumnByLineageID)");
            var cols = metaEv.Payload["columns"] as List<object?>;
            check(cols is not null && cols.Count == 3, "Resolved 3 live columns (excluding optimized-out column)");

            var batchEv = all.FirstOrDefault(e => (string?)e.Payload["type"] == "execution.viewerBatch");
            check(batchEv.Payload is not null, "Emitted execution.viewerBatch on ProcessInput");
            check(batchEv.Sensitive, "execution.viewerBatch emitted with sensitive: true");
            var rows = batchEv.Payload!["rows"] as List<object?>;
            check(rows is not null && rows.Count == 2, "Streamed 2 buffered rows");
            var row0 = rows![0] as List<object?>;
            var row1 = rows[1] as List<object?>;
            check((string?)row0![0] == "1001" && (string?)row0[1] == "Contoso" && (string?)row0[2] == "[0xDEADBEEF (4 bytes)]", "Formatted int, string, and binary BLOB summary");
            check((string?)row1![0] == "1002" && row1[1] is null, "Preserved NULL cells cleanly");

            // 4. Zero-reflection fast path once sampling is capped (no IsNull / indexer calls on subsequent buffers).
            var capSpec = new DataViewerTapSpec("dv-cap-fast", "DFT_1", "Path_1", "Source -> Dest");
            var capEvents = new List<Dictionary<string, object?>>();
            DataViewerSessionRegistry.RegisterRun("run-cap-fast", new[] { capSpec }, cts.Token, (val, _, _) =>
            {
                if (val is Dictionary<string, object?> map) capEvents.Add(map);
            }, maxTotalHostTapBytes: 64);
            try
            {
                var capInstance = Activator.CreateInstance(resolved)!;
                var capMeta = new MockComponentMetaData("dv-cap-fast", bufferId: 77, new[]
                {
                    new MockVirtualColumn("Payload", lineageId: 101, "DT_WSTR")
                });
                var capBm = new MockBufferManager(expectedBufferId: 77, new Dictionary<int, int> { [101] = 0 });
                resolved.GetProperty("ComponentMetaData")!.SetValue(capInstance, capMeta);
                resolved.GetProperty("BufferManager")!.SetValue(capInstance, capBm);
                resolved.GetMethod("PreExecute")!.Invoke(capInstance, null);

                // First buffer trips bytesCapped (1,024-byte budget floor).
                var firstBuf = new MockPipelineBuffer(new object?[][] { new object?[] { new string('A', 2000) } }, endOfRowset: false);
                resolved.GetMethod("ProcessInput")!.Invoke(capInstance, new object[] { 1, firstBuf });

                // Second buffer runs while IsSamplingCapped==true -> zero IsNull / indexer reflection calls!
                var secondBuf = new MockPipelineBuffer(new object?[][]
                {
                    new object?[] { "row2" },
                    new object?[] { "row3" },
                    new object?[] { "row4" }
                }, endOfRowset: true);
                resolved.GetMethod("ProcessInput")!.Invoke(capInstance, new object[] { 1, secondBuf });
                check(secondBuf.IsNullCallCount == 0 && secondBuf.IndexerCallCount == 0, "Capped ProcessInput fast-path skips all per-cell reflection reads");
                var finalBatch = capEvents.LastOrDefault(e => (string?)e["type"] == "execution.viewerBatch");
                check(finalBatch is not null && (bool?)finalBatch["endOfRowset"] == true && (long?)finalBatch["totalRowsSeen"] == 4L, "Capped ProcessInput fast-path preserves totalRowsSeen and endOfRowset");
            }
            finally
            {
                DataViewerSessionRegistry.UnregisterRun("run-cap-fast");
            }
        }
        finally
        {
            DataViewerSessionRegistry.UnregisterRun("run-dyn");
        }
        }
        finally
        {
            AppDomain.CurrentDomain.AssemblyResolve -= mockResolver;
        }
    }

    private static void CheckNativePathTotals(Action<bool, string> check)
    {
        var events = new List<Dictionary<string, object?>>();
        var droppedFinal = false;
        using var batcher = new ExecutionEventBatcher("native", (value, droppable) =>
        {
            if (value is not Dictionary<string, object?> map) return;
            events.Add(map);
            if (droppable && (string?)map["type"] == "execution.rowCounts") droppedFinal = true;
        }, flushIntervalMs: 0);
        List<Dictionary<string, object?>> Items(string kind, string key) => events
            .Where(e => (string?)e["type"] == kind)
            .SelectMany(e => ((System.Collections.IEnumerable)e[key]!).Cast<Dictionary<string, object?>>()).ToList();

        const string flow = "Load Orders";
        const string path = @"Package\Batch Loop\Load Orders.Paths[OLE DB Source Output]";
        var paths = DataViewerTapInjector.ReadPipelinePaths(Format8NestedSortedPackageXml, Array.Empty<byte>(), 0, null);
        var bridge = new DtsEventsBridge(batcher, () => false, paths: paths);
        var task = new { ID = "{33333333-3333-3333-3333-333333333333}", Name = flow, CreationName = "Microsoft.Pipeline" };
        void Wrote(int code, string rows) => bridge.Invoke("OnInformation", new object?[] {
            task, code, "SSIS.Pipeline", $"\"Merge Join Dest\" wrote {rows} rows.", "", 0, "", true });
        // SSIS 17 supplied this eight-field layout, and only reported the first buffer.
        object?[] notification = { task, "OnPipelineRowsSent", "", new object[] {
            new object(), 69, "OLE DB Source Output", 2, "Merge Join Dest", 3, "OLE DB Destination Input", 10000
        }, "SSIS.Pipeline", false };
        bridge.Invoke("OnPreExecute", new object?[] { task, true });
        bridge.Invoke("OnCustomEvent", notification);
        Wrote(0, "1234"); // A script's own text is not a pipeline counter.
        batcher.Flush(true);
        check(notification[5] is true && !Items("execution.rowCounts", "updates").Any()
            && Items("execution.log", "entries").All(e => (string?)e["source"] != "69" && !e.ContainsKey("rows")),
            "SSIS 17 path, component and input IDs and first buffer never appear as a row total");

        Wrote(0x4004300B, "300,000");
        bridge.Invoke("OnPostExecute", new object?[] { task, true });
        batcher.Flush(false);
        check(!droppedFinal, "A timer flush cannot mark a final row count as droppable");
        var update = Items("execution.rowCounts", "updates").SingleOrDefault();
        check(update is not null && (long?)update["rows"] == 300_000 && (string?)update["pathId"] == path
            && (string?)update["sourceName"] == "Sorted Source" && (string?)update["destName"] == "Merge Join Dest",
            "The final Windows destination count resolves to the package path and named components");
        check(Items("execution.log", "entries").Any(e => (string?)e["source"] == "Merge Join Dest"
                && e.TryGetValue("rows", out var rows) && (long?)rows == 300_000)
            && bridge.GetPerformanceOutcome().Spans.Single().RowsProcessed == 300_000,
            "Output and Timeline use the final 300,000 rows even when the only notification contained 10,000");

        events.Clear();
        var injected = DataViewerTapInjector.InjectIntoPackageXml(Format8NestedSortedPackageXml,
            new[] { new DataViewerTapSpec("count", task.ID, path, "OLE DB Source Output") }, "TestType, TestAssembly").Taps.Single();
        var viewerBridge = new DtsEventsBridge(batcher, () => false, paths: paths);
        using var viewer = new DataViewerSession("native", new DataViewerTapSpec("count", task.ID, path, "OLE DB Source Output"),
            new DataViewerBudgetTracker(), CancellationToken.None, (_, _, _) => { }, maxRows: 1);
        viewer.CompletedPathRows = rows => viewerBridge.ReportCompletedTap(injected, rows);
        viewer.OnPreExecute(new[] { new DataViewerColumnMeta("Id", "1", "DT_I4", 0) }, 0);
        viewer.OnBufferRows(new[] { new string?[] { "1" }, new string?[] { "2" } }, endOfRowset: false);
        for (var i = 0; i < 29; i++) viewer.OnCappedBuffer(10_000, endOfRowset: false);
        batcher.Flush(true);
        check(viewer.IsSamplingCapped && !Items("execution.rowCounts", "updates").Any(),
            "A partial viewer sample is not published as a completed path");
        viewer.OnCappedBuffer(9_998, endOfRowset: true);
        batcher.Flush(true);
        var sampled = Items("execution.rowCounts", "updates").SingleOrDefault();
        check(sampled is not null && (long?)sampled["rows"] == 300_000 && (string?)sampled["pathId"] == path
            && (bool?)sampled["active"] == false && viewer.RowsSampled == 1,
            "The viewer counts every buffer through end of rowset, independently of the sample limit");

        events.Clear();
        bridge.Invoke("OnCustomEvent", notification);
        Wrote(0x4004300B, "0");
        batcher.Flush(true);
        check(!Items("execution.rowCounts", "updates").Any(),
            "A destination's written count cannot label a path that carried a larger buffer");

        events.Clear();
        Wrote(0x4004300B, "3000000000");
        batcher.Flush(true);
        check((long?)Items("execution.rowCounts", "updates").SingleOrDefault()?["rows"] == 3_000_300_000L,
            "Loop totals crossing the signed 32-bit boundary remain exact");

        var ambiguous = new PipelinePaths();
        ambiguous.AddFlow(task.ID, null, flow, new[] {
            new PipelinePath("A", "A", "Source A", "Merge", "left"), new PipelinePath("B", "B", "Source B", "Merge", "right"),
            new PipelinePath("C", "C", "Source C", "Redirect", "input"), new PipelinePath("D", "D", "Redirect", "Failures", "errors")
        });
        check(ambiguous.ToDestination(task.ID, null, flow, "Merge") is null
            && paths.ToDestination("other", null, flow, "Merge Join Dest") is null,
            "Neither multiple inputs nor another package's same-named task can claim the component total");
        check(ambiguous.ToDestination(task.ID, null, flow, "Redirect") is null,
            "A destination writing an error path cannot supply its incoming path's row total");
    }

    private static void CheckDtsEventsBridgeAliasAndLoopIterations(Action<bool, string> check)
    {
        var events = new List<Dictionary<string, object?>>();
        using var batcher = new ExecutionEventBatcher("run-alias", (val, _) =>
        {
            if (val is Dictionary<string, object?> map) events.Add(map);
        });
        var bridge = new DtsEventsBridge(batcher, isCancelled: () => false);
        bridge.RegisterTapPathAliases(new[]
        {
            new InjectedTapRecord(
                viewerId: "dv-a",
                taskId: "DFT1",
                originalPathId: @"Package\DFT.Paths[MainOut]",
                originalPathName: "MainOut",
                sourceComponentName: "OLE DB Source",
                destComponentName: "OLE DB Destination",
                tapComponentName: "VariaTap_1",
                upstreamPathId: @"Package\DFT.Paths[VariaTapPath_1]",
                upstreamPathName: "VariaTapPath_1",
                downstreamPathId: @"Package\DFT.Paths[MainOut]",
                downstreamPathName: "MainOut",
                preservedIsSorted: false)
        });

        // 1. Upstream hop Source -> VariaTap_1 is SUPPRESSED.
        var fireAgain = true;
        object[] upstreamArgs = { @"Package\DFT.Paths[VariaTapPath_1]", "VariaTapPath_1", "1", "OLE DB Source", "2", "VariaTap_1", 500L };
        bridge.Invoke("OnCustomEvent", new object?[] { "DFT", "OnPipelineRowsSent", "", upstreamArgs, "DFT", fireAgain });

        // 2. Downstream hop VariaTap_1 -> OLE DB Destination is REMAPPED to OLE DB Source -> OLE DB Destination.
        object[] downstreamArgs = { @"Package\DFT.Paths[MainOut]", "MainOut", "2", "VariaTap_1", "3", "OLE DB Destination", 500L };
        bridge.Invoke("OnCustomEvent", new object?[] { "DFT", "OnPipelineRowsSent", "", downstreamArgs, "DFT", fireAgain });

        // 3. Synthetic OnInformation "VariaTap_1" wrote 500 rows is SUPPRESSED.
        bridge.Invoke("OnInformation", new object?[] { "DFT", 0x4004300B, "DFT", "\"VariaTap_1\" wrote 500 rows.", "", 0, "", fireAgain });

        batcher.FlushFinal();

        var rowEvents = events.Where(e => (string?)e["type"] == "execution.rowCounts").ToList();
        check(rowEvents.Count == 1 && events.Where(e => (string?)e["type"] == "execution.log")
            .SelectMany(e => ((System.Collections.IEnumerable)e["entries"]!).Cast<Dictionary<string, object?>>())
            .All(e => !((string)e["message"]!).Contains("VariaTap_1")),
            "Suppressed duplicate Source->Tap hop and synthetic VariaTap_1 info row message");
        var updates = rowEvents[0]["updates"] as List<object?>;
        check(updates is not null && updates.Count == 1, "Emitted exactly 1 remapped path row update");
        var u0 = updates![0] as Dictionary<string, object?>;
        check((string?)u0!["pathId"] == @"Package\DFT.Paths[MainOut]" && (string?)u0["sourceName"] == "OLE DB Source" && (string?)u0["destName"] == "OLE DB Destination" && (long?)u0["rows"] == 500L, "Remapped Tap->Dest back to exact original Source->Dest row count (500, not 1000)");

        // 4. Loop iterationIndex increments on each PreExecute.
        var metaIterations = new List<long>();
        using var cts = new CancellationTokenSource();
        using var session = new DataViewerSession("run-loop", new DataViewerTapSpec("dv-loop", "DFT", "P1", "P1"), new DataViewerBudgetTracker(), cts.Token, (ev, _, _) =>
        {
            if (ev is Dictionary<string, object?> m && (string?)m["type"] == "execution.viewerMeta" && m["iterationIndex"] is long iter)
                metaIterations.Add(iter);
        });
        session.OnPreExecute(new[] { new DataViewerColumnMeta("Id", "1", "DT_I4", 0) }, 0);
        session.OnPreExecute(new[] { new DataViewerColumnMeta("Id", "1", "DT_I4", 0) }, 0);
        session.OnPreExecute(new[] { new DataViewerColumnMeta("Id", "1", "DT_I4", 0) }, 0);
        session.ReleaseHandles();
        check(metaIterations.SequenceEqual(new[] { 1L, 2L, 3L }), "iterationIndex increments cleanly (1, 2, 3) across ForLoop/ForEachLoop executions");
    }

    private static void CheckDeadlockProofBackpressureAndBounds(Action<bool, string> check)
    {
        // 1. Pause -> blocks ProcessInput -> StepBuffer releases exactly 1 buffer -> Detach/Cancel unblocks in < 100 ms!
        var batches = new ConcurrentQueue<Dictionary<string, object?>>();
        using var cts = new CancellationTokenSource();
        var session = new DataViewerSession(
            "run-bp",
            new DataViewerTapSpec("dv-bp", "DFT", "P1", "P1", startPaused: true),
            new DataViewerBudgetTracker(),
            cts.Token,
            (ev, _, _) => { if (ev is Dictionary<string, object?> m && (string?)m["type"] == "execution.viewerBatch") batches.Enqueue(m); });

        try
        {
            session.OnPreExecute(new[] { new DataViewerColumnMeta("Val", "1", "DT_WSTR", 0) }, 0);

            using var firstEntered = new ManualResetEventSlim(false);
            using var firstDone = new ManualResetEventSlim(false);
            using var secondDone = new ManualResetEventSlim(false);

            var worker = Task.Run(() =>
            {
                firstEntered.Set();
                session.OnBufferRows(new[] { new[] { "buf-1" } }, endOfRowset: false);
                firstDone.Set();
                session.OnBufferRows(new[] { new[] { "buf-2" } }, endOfRowset: true);
                secondDone.Set();
            });

            check(firstEntered.Wait(1000), "Worker thread entered paused ProcessInput");
            check(!firstDone.Wait(40), "Paused viewer holds ProcessInput without advancing");

            // Step exactly one buffer.
            var (stepped, _) = session.ApplyControl("stepBuffer");
            check(stepped, "stepBuffer control accepted");
            check(firstDone.Wait(1000), "stepBuffer released exactly 1 buffer");
            check(!secondDone.Wait(40), "Second buffer remains paused after single stepBuffer");

            // Detach unblocks paused second buffer in < 100 ms!
            var sw = Stopwatch.StartNew();
            session.ApplyControl("detach");
            check(secondDone.Wait(1000), "Detach unblocked paused ProcessInput");
            sw.Stop();
            check(sw.ElapsedMilliseconds < 100, $"Detach unblocked paused ProcessInput in {sw.ElapsedMilliseconds} ms (< 100 ms)");
            worker.Wait(1000);
            check(batches.Count == 1, "Only stepped buffer was sampled; detached buffer passed straight through");
        }
        finally
        {
            session.ReleaseHandles();
        }

        // 2. CancellationToken (Stop / Host Shutdown) unblocks paused ProcessInput in < 100 ms!
        using var cancelCts = new CancellationTokenSource();
        var cancelSession = new DataViewerSession(
            "run-cancel",
            new DataViewerTapSpec("dv-cancel", "DFT", "P1", "P1", startPaused: true),
            new DataViewerBudgetTracker(),
            cancelCts.Token,
            (_, _, _) => { });
        try
        {
            using var started = new ManualResetEventSlim(false);
            var blocked = Task.Run(() =>
            {
                started.Set();
                cancelSession.OnBufferRows(new[] { new[] { "held" } }, endOfRowset: true);
            });
            check(started.Wait(1000), "Cancel test worker entered paused WaitBeforeBuffer");
            Thread.Sleep(25);
            var swCancel = Stopwatch.StartNew();
            cancelCts.Cancel();
            check(blocked.Wait(1000), "CancelToken unblocked paused ProcessInput");
            swCancel.Stop();
            check(swCancel.ElapsedMilliseconds < 100, $"Stop/Cancel unblocked paused ProcessInput in {swCancel.ElapsedMilliseconds} ms (< 100 ms)");
        }
        finally
        {
            cancelSession.ReleaseHandles();
        }

        // 3. 512-column cap, 4,000-char cell clamp, maxRows cap, and 32 MiB (tested via custom small cap) budget cap.
        using var capCts = new CancellationTokenSource();
        var capEvents = new List<Dictionary<string, object?>>();
        var capSession = new DataViewerSession(
            "run-cap",
            new DataViewerTapSpec("dv-cap", "DFT", "P1", "P1"),
            new DataViewerBudgetTracker(maxBytes: 12 * 1024),
            capCts.Token,
            (ev, _, _) => { if (ev is Dictionary<string, object?> m) capEvents.Add(m); },
            maxRows: 5);
        try
        {
            var manyCols = Enumerable.Range(0, 600).Select(i => new DataViewerColumnMeta($"C{i}", i.ToString(), "DT_WSTR", i)).ToList();
            capSession.OnPreExecute(manyCols, 0);
            var metaEv = capEvents.First(e => (string?)e["type"] == "execution.viewerMeta");
            check((metaEv["columns"] as List<object?>)?.Count == DataViewerSession.MaxColumns && (bool?)metaEv["columnsTruncated"] == true, "Caps viewer columns strictly at 512 with columnsTruncated=true");

            // Cell clamping to 4,000 chars + byte budget cap.
            var hugeCell = new string('X', 6_000);
            var rows = Enumerable.Range(0, 10).Select(_ => new[] { hugeCell }).ToList();
            capSession.OnBufferRows(rows, endOfRowset: true);
            var batchEvents = capEvents.Where(e => (string?)e["type"] == "execution.viewerBatch").ToList();
            check(batchEvents.Count >= 1, "Emitted bounded batch events under tight byte cap");
            var firstRow = (batchEvents[0]["rows"] as List<object?>)?[0] as List<object?>;
            check(((string?)firstRow?[0])?.Length == DataViewerSession.MaxCellChars, "Clamps individual cells strictly to 4,000 characters");
            check(capSession.IsBytesCapped, "Shared DataViewerBudgetTracker trips bytesCapped cleanly without throwing");
        }
        finally
        {
            capSession.ReleaseHandles();
        }
    }

    private static void CheckSensitiveWireChunkingAndProtocolZeroing(Action<bool, string> check)
    {
        // 1. Wide 512-column buffers & extreme single wide rows split strictly under 192 KiB serialized MsgPack bytes!
        var wireSizes = new List<int>();
        var sensitiveFlags = new List<bool>();
        var wideRowDroppableFlags = new List<bool>();
        var wideRowChunkCount = 0;
        var wideRowReceivedCols = 0;
        var endOfRowsetCount = 0;
        using var cts = new CancellationTokenSource();
        var session = new DataViewerSession(
            "run-wire",
            new DataViewerTapSpec("dv-wire", "DFT", "P1", "P1"),
            new DataViewerBudgetTracker(),
            cts.Token,
            (ev, droppable, sensitive) =>
            {
                if (ev is Dictionary<string, object?> map && (string?)map["type"] == "execution.viewerBatch")
                {
                    var encodedSize = DataViewerSession.MeasureMsgPackSize(map);
                    wireSizes.Add(encodedSize);
                    sensitiveFlags.Add(sensitive);
                    if ((bool?)map["endOfRowset"] == true) endOfRowsetCount++;
                    if (map.TryGetValue("wideRow", out var wrObj) && wrObj is Dictionary<string, object?> wr)
                    {
                        wideRowChunkCount++;
                        wideRowDroppableFlags.Add(droppable);
                        if (wr["cells"] is List<object?> cells) wideRowReceivedCols += cells.Count;
                    }
                }
            });

        try
        {
            var cols = Enumerable.Range(0, 512).Select(i => new DataViewerColumnMeta($"Col{i}", i.ToString(), "DT_WSTR", i)).ToList();
            session.OnPreExecute(cols, 0);

            // 15 wide 512-col rows (~25 KiB each => ~375 KiB total -> MUST split into multiple <= 192 KiB batches).
            var normalWideRows = new List<string?[]>();
            for (var r = 0; r < 15; r++)
            {
                var row = new string?[512];
                for (var c = 0; c < 512; c++) row[c] = $"r{r}_c{c}_" + new string('a', 36);
                normalWideRows.Add(row);
            }
            session.OnBufferRows(normalWideRows, endOfRowset: false);

            // Extreme single 512-col row where each cell is 1,000 chars (~512 KiB in 1 row -> MUST split via wideRow chunks <= 192 KiB!).
            var extremeRow = new string?[512];
            for (var c = 0; c < 512; c++) extremeRow[c] = new string('Z', 1_000);
            session.OnBufferRows(new[] { extremeRow }, endOfRowset: true);

            check(wireSizes.Count >= 5, $"Split wide 512-col buffers into {wireSizes.Count} sequential chunks");
            check(wireSizes.All(s => s <= DataViewerSession.MaxBatchWireBytes), $"Every execution.viewerBatch wire size <= 192 KiB (max observed: {wireSizes.Max()} bytes)");
            check(sensitiveFlags.All(s => s), "Every execution.viewerBatch frame carried sensitive: true");
            check(wideRowChunkCount >= 3, $"Extreme 512 KiB single row split into {wideRowChunkCount} <= 192 KiB wideRow chunks");
            check(wideRowReceivedCols == 512, $"All 512 columns of wideRow delivered without silent drop (got {wideRowReceivedCols})");
            check(wideRowDroppableFlags.All(d => !d), "Wide-row chunks sent non-droppable so Outbound never drops a middle chunk");
            check(endOfRowsetCount == 1, $"Buffer ending on wide row emitted endOfRowset=true exactly once (got {endOfRowsetCount})");
        }
        finally
        {
            session.ReleaseHandles();
        }

        // Rows too narrow for the byte limit: main rejects a batch over MaxBatchRows, so the row limit must split them.
        var narrowChunks = new List<List<object?>>();
        var narrowSession = new DataViewerSession(
            "run-narrow",
            new DataViewerTapSpec("dv-narrow", "DFT", "P1", "P1"),
            new DataViewerBudgetTracker(),
            cts.Token,
            (ev, _, _) => { if (ev is Dictionary<string, object?> map && map.TryGetValue("rows", out var rows) && rows is List<object?> list) narrowChunks.Add(list); });
        try
        {
            narrowSession.OnPreExecute(new[] { new DataViewerColumnMeta("Id", "1", "DT_WSTR", 0) }, 0);
            narrowSession.OnBufferRows(Enumerable.Range(1, 10_000).Select(i => new string?[] { i.ToString() }).ToList(), endOfRowset: true);
            check(narrowChunks.Sum(c => c.Count) == 10_000
                && narrowChunks.Max(c => c.Count) == DataViewerSession.MaxBatchRows
                && (narrowChunks[0][0] as List<object?>)?[0] as string == "1",
                "Splits narrow rows at MaxBatchRows and delivers every row from the first");
        }
        finally
        {
            narrowSession.ReleaseHandles();
        }

        // A viewer cut short by a failure or Stop sends its final counts, which is not the user's Detach; one whose path
        // ended, or that the user detached, has nothing to add.
        List<string> StatesOf(Action<DataViewerSession> act)
        {
            var states = new List<string>();
            var session = new DataViewerSession("run-release", new DataViewerTapSpec("dv-release", "DFT", "P1", "P1"), new DataViewerBudgetTracker(), cts.Token,
                (ev, _, _) => { if (ev is Dictionary<string, object?> map && map["type"] as string == "execution.viewerStatus") states.Add($"{map["state"]} {map["rowsSampled"]}"); });
            try
            {
                session.OnPreExecute(new[] { new DataViewerColumnMeta("Id", "1", "DT_WSTR", 0) }, 0);
                session.OnBufferRows(new List<string?[]> { new string?[] { "1" }, new string?[] { "2" } }, endOfRowset: false);
                act(session);
                session.ReportRelease();
                session.ReportRelease();
            }
            finally
            {
                session.ReleaseHandles();
            }
            return states;
        }
        check(StatesOf(session => session.Dispose()).SequenceEqual(new[] { "released 2" })
            && StatesOf(session => session.OnPostExecute()).SequenceEqual(new[] { "completed 2" })
            && StatesOf(session => session.ApplyControl("detach")).SequenceEqual(new[] { "detached 2" }),
            "A Data Viewer cut short by a failure or Stop reports its final counts as released, never as detached");

        // A run reports the releases itself, while its viewers are still registered.
        var releaseStates = new List<string>();
        using (var store = new StageStore())
        using (var registry = new ExecutionRegistry())
        using (var ctx = new RequestContext(2, ExecutionRunHandler.MethodName, 10_000, sendEvent: (_, payload, _) =>
        {
            if (payload is not Dictionary<string, object?> map) return;
            // The mock runtime moves no rows, so the viewer gets its own, and is let go of as by a failure.
            if (map["type"] as string == "execution.started" && DataViewerSessionRegistry.TryGetViewer("dv-run", out var viewer))
            {
                viewer!.OnPreExecute(new[] { new DataViewerColumnMeta("OrderId", "1", "DT_I4", 0) }, 0);
                viewer.OnBufferRows(new List<string?[]> { new string?[] { "1" }, new string?[] { "2" } }, endOfRowset: false);
                viewer.Dispose();
            }
            if (map["type"] as string == "execution.viewerStatus") releaseStates.Add($"{map["state"]} {map["rowsSampled"]}");
        }))
        {
            var runHandler = new ExecutionRunHandler(store, new RuntimeAssemblyLoader(ExecutionHandlerChecks.MockLocator()), new DynamicAdapterEmitter("Varia.SsisHost.Tests.ViewerRelease"), registry);
            runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["runId"] = "run-viewer-release",
                ["scope"] = "package",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(Format8NestedSortedPackageXml)),
                ["targetBand"] = "16.0",
                ["dataViewers"] = new List<object?>
                {
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["viewerId"] = "dv-run",
                        ["taskId"] = "{33333333-3333-3333-3333-333333333333}",
                        ["pathId"] = @"Package\Batch Loop\Load Orders.Paths[OLE DB Source Output]",
                        ["pathName"] = "OLE DB Source Output"
                    }
                }
            }, ctx).GetAwaiter().GetResult();
        }
        check(releaseStates.SequenceEqual(new[] { "released 2" }), $"A run sends the final counts of a viewer it cut short (got {string.Join(", ", releaseStates)})");

        // 2. RequestContext.SendEvent(..., sensitive: true) forwards sensitive flag to callback.
        var sawSensitive = false;
        using var reqCtx = new RequestContext(1, ExecutionRunHandler.MethodName, 5000, cancelled: null, sendEvent: (_, _, _, sens) => sawSensitive = sens);
        reqCtx.SendEvent(new Dictionary<string, object?> { ["type"] = "execution.viewerBatch" }, droppable: true, sensitive: true);
        check(sawSensitive, "RequestContext.SendEvent forwards sensitive=true to ProtocolHost.SendEvent");
    }

    private static void CheckViewerControlHandler(Action<bool, string> check)
    {
        var handler = new ExecutionViewerControlHandler();
        check(handler.Method == "ssisHost.exec.viewerControl", "ExecutionViewerControlHandler registers ssisHost.exec.viewerControl");
        check(!handler.IsSensitiveRequest && !handler.IsSensitiveResponse, "viewerControl is non-sensitive request/response");

        using var cts = new CancellationTokenSource();
        DataViewerSessionRegistry.RegisterRun("run-ctrl", new[] { new DataViewerTapSpec("dv-ctrl", "DFT", "P1", "P1") }, cts.Token, (_, _, _) => { });
        try
        {
            using var ctx = new RequestContext(55, ExecutionViewerControlHandler.MethodName, 5000);
            var pauseRes = (Dictionary<string, object?>)handler.HandleAsync(new Dictionary<string, object?>
            {
                ["runId"] = "run-ctrl",
                ["viewerId"] = "dv-ctrl",
                ["action"] = "pause"
            }, ctx).GetAwaiter().GetResult();
            check((bool?)pauseRes["applied"] == true && (bool?)pauseRes["found"] == true && (string?)pauseRes["state"] == "paused", "viewerControl pauses active viewer");

            var resumeRes = (Dictionary<string, object?>)handler.HandleAsync(new Dictionary<string, object?>
            {
                ["runId"] = "run-ctrl",
                ["viewerId"] = "dv-ctrl",
                ["action"] = "resume"
            }, ctx).GetAwaiter().GetResult();
            check((bool?)resumeRes["applied"] == true && (string?)resumeRes["state"] == "streaming", "viewerControl resumes paused viewer");

            var missRes = (Dictionary<string, object?>)handler.HandleAsync(new Dictionary<string, object?>
            {
                ["runId"] = "run-ctrl",
                ["viewerId"] = "missing",
                ["action"] = "detach"
            }, ctx).GetAwaiter().GetResult();
            check((bool?)missRes["found"] == false && (bool?)missRes["applied"] == false, "viewerControl returns found=false for unknown viewerId");
        }
        finally
        {
            DataViewerSessionRegistry.UnregisterRun("run-ctrl");
        }
    }

    private static void CheckOptionalLiveManagedDts17Sanity(Action<bool, string> check)
    {
        // Opportunistic live SQL Server 2025 ManagedDTS 17.0 sanity check when installed on this machine.
        var locator = new WindowsManagedDtsLocator();
        var band17 = locator.ProbeBands().FirstOrDefault(b => b.Band == "17.0" && b.Installed);
        if (band17 is null) return;

        var managedDts17 = locator.LoadBand("17.0");
        var pipelineHost17 = DataViewerTapRuntime.ResolvePipelineHostAssembly(managedDts17, "17.0");
        if (pipelineHost17 is null) return;

        var binding = DataViewerTapRuntime.EnsureTapComponentType(managedDts17, "17.0");
        var resolved = Type.GetType(binding.UserComponentTypeName, throwOnError: true);
        var instance = Activator.CreateInstance(resolved!);
        check(instance is not null, "Live SQL 2025 ManagedDTS 17.0 dynamic PipelineComponent subclass instantiated cleanly via Type.GetType");
    }

    private sealed class MockTapDtsLocator : IManagedDtsLocator
    {
        private readonly Assembly assembly;
        public MockTapDtsLocator(Assembly assembly) { this.assembly = assembly; }
        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => new[] { new ManagedDtsBandInfo("16.0", "2022", "16.0.0.0", true, "16.0.0.0", "mock") };
        public Assembly LoadBand(string band) => assembly;
    }

    public sealed class MockCustomProp
    {
        public MockCustomProp(string name, object value) { Name = name; Value = value; }
        public string Name { get; }
        public object Value { get; }
    }

    public sealed class MockVirtualColumn
    {
        public MockVirtualColumn(string name, int lineageId, string dataType)
        {
            Name = name;
            LineageID = lineageId;
            DataType = dataType;
        }
        public string Name { get; }
        public int LineageID { get; }
        public string DataType { get; }
    }

    public sealed class MockVirtualInput
    {
        public MockVirtualInput(IReadOnlyList<MockVirtualColumn> cols) { VirtualInputColumnCollection = cols; }
        public IReadOnlyList<MockVirtualColumn> VirtualInputColumnCollection { get; }
    }

    public sealed class MockInput
    {
        private readonly IReadOnlyList<MockVirtualColumn> cols;
        public MockInput(int bufferId, IReadOnlyList<MockVirtualColumn> cols) { Buffer = bufferId; this.cols = cols; }
        public int Buffer { get; }
        public MockVirtualInput GetVirtualInput() => new(cols);
    }

    public sealed class MockComponentMetaData
    {
        public MockComponentMetaData(string viewerId, int bufferId, IReadOnlyList<MockVirtualColumn> cols)
        {
            CustomPropertyCollection = new[] { new MockCustomProp("TapViewerId", viewerId) };
            InputCollection = new[] { new MockInput(bufferId, cols) };
        }
        public IReadOnlyList<MockCustomProp> CustomPropertyCollection { get; }
        public IReadOnlyList<MockInput> InputCollection { get; }
    }

    public sealed class MockBufferManager
    {
        private readonly int expectedBufferId;
        private readonly Dictionary<int, int> map;
        public MockBufferManager(int expectedBufferId, Dictionary<int, int> map)
        {
            this.expectedBufferId = expectedBufferId;
            this.map = map;
        }
        public int CallCount { get; private set; }
        public int FindColumnByLineageID(int bufferId, int lineageId)
        {
            CallCount++;
            if (bufferId != expectedBufferId) return -1;
            return map.TryGetValue(lineageId, out var idx) ? idx : -1;
        }
    }

    public sealed class MockPipelineBuffer
    {
        private readonly object?[][] rows;
        private int cursor = -1;
        public MockPipelineBuffer(object?[][] rows, bool endOfRowset)
        {
            this.rows = rows;
            EndOfRowset = endOfRowset;
        }
        public bool EndOfRowset { get; }
        public int IsNullCallCount { get; private set; }
        public int IndexerCallCount { get; private set; }
        public bool NextRow() => ++cursor < rows.Length;
        public bool IsNull(int columnIndex) { IsNullCallCount++; return rows[cursor][columnIndex] is null; }
        public object? this[int columnIndex] { get { IndexerCallCount++; return rows[cursor][columnIndex]; } }
    }

    internal static class SyntheticPipelineHostBuilder
    {
        private static Assembly? cached;
        private static readonly object gate = new();

        public static Assembly BuildAssembly()
        {
            lock (gate)
            {
                if (cached is not null) return cached;

                var asmName = new AssemblyName("Varia.SsisHost.Tests.SyntheticPipelineHost");
                var asmBuilder = AssemblyBuilder.DefineDynamicAssembly(asmName, AssemblyBuilderAccess.Run);
                DefineTypes(asmBuilder.DefineDynamicModule("Varia.SsisHost.Tests.SyntheticPipelineHost.dll"));
                cached = asmBuilder;
                return cached;
            }
        }

        /// <summary>The mock ManagedDTS defines them too, so that a run in it can carry a Data Viewer.</summary>
        public static void DefineTypes(ModuleBuilder mod)
        {
            // enum Microsoft.SqlServer.Dts.Pipeline.ComponentType { SourceAdapter = 0, Transform = 1, DestinationAdapter = 2 }
            var enumBuilder = mod.DefineEnum("Microsoft.SqlServer.Dts.Pipeline.ComponentType", TypeAttributes.Public, typeof(int));
            enumBuilder.DefineLiteral("SourceAdapter", 0);
            enumBuilder.DefineLiteral("Transform", 1);
            enumBuilder.DefineLiteral("DestinationAdapter", 2);
            var compTypeEnum = enumBuilder.CreateType()!;

            // class Microsoft.SqlServer.Dts.Pipeline.DtsPipelineComponentAttribute : Attribute
            var attrBuilder = mod.DefineType("Microsoft.SqlServer.Dts.Pipeline.DtsPipelineComponentAttribute", TypeAttributes.Public | TypeAttributes.Class, typeof(Attribute));
            var dnField = attrBuilder.DefineField("_displayName", typeof(string), FieldAttributes.Private);
            var ctField = attrBuilder.DefineField("_componentType", compTypeEnum, FieldAttributes.Private);
            EmitAutoProp(attrBuilder, "DisplayName", typeof(string), dnField);
            EmitAutoProp(attrBuilder, "ComponentType", compTypeEnum, ctField);
            attrBuilder.CreateType();

            // class Microsoft.SqlServer.Dts.Pipeline.PipelineComponent
            var baseBuilder = mod.DefineType("Microsoft.SqlServer.Dts.Pipeline.PipelineComponent", TypeAttributes.Public | TypeAttributes.Class);
            var mdField = baseBuilder.DefineField("_metaData", typeof(object), FieldAttributes.Private);
            var bmField = baseBuilder.DefineField("_bufferManager", typeof(object), FieldAttributes.Private);
            EmitAutoProp(baseBuilder, "ComponentMetaData", typeof(object), mdField);
            EmitAutoProp(baseBuilder, "BufferManager", typeof(object), bmField);

            EmitEmptyVirtual(baseBuilder, "PreExecute", Type.EmptyTypes);
            EmitEmptyVirtual(baseBuilder, "PostExecute", Type.EmptyTypes);
            EmitEmptyVirtual(baseBuilder, "ProcessInput", new[] { typeof(int), typeof(object) });

            baseBuilder.CreateType();
        }

        private static void EmitAutoProp(TypeBuilder tb, string name, Type propType, FieldBuilder field)
        {
            var prop = tb.DefineProperty(name, PropertyAttributes.None, propType, null);
            var getter = tb.DefineMethod("get_" + name, MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig, propType, Type.EmptyTypes);
            var gIl = getter.GetILGenerator();
            gIl.Emit(OpCodes.Ldarg_0);
            gIl.Emit(OpCodes.Ldfld, field);
            gIl.Emit(OpCodes.Ret);

            var setter = tb.DefineMethod("set_" + name, MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig, typeof(void), new[] { propType });
            var sIl = setter.GetILGenerator();
            sIl.Emit(OpCodes.Ldarg_0);
            sIl.Emit(OpCodes.Ldarg_1);
            sIl.Emit(OpCodes.Stfld, field);
            sIl.Emit(OpCodes.Ret);

            prop.SetGetMethod(getter);
            prop.SetSetMethod(setter);
        }

        private static void EmitEmptyVirtual(TypeBuilder tb, string name, Type[] paramTypes)
        {
            var m = tb.DefineMethod(name, MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.HideBySig | MethodAttributes.NewSlot, typeof(void), paramTypes);
            var il = m.GetILGenerator();
            il.Emit(OpCodes.Ret);
        }
    }
}
