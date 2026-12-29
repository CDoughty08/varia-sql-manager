using System.Diagnostics;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.DataFlow;

namespace Varia.Backend.Tests;

internal static class SsisWave3AuditChecks
{
    public const string Argument = "--ssis-wave3-audit-checks";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        CheckC07ComponentCreationClassificationAndUnionAllInputs(check);
        CheckC08ComponentRenameIdMatchingAndRefIdCascade(check);
        await CheckC10ConcurrentPackageAndDataFlowSavesSerializedAsync(check, json);
        await CheckH10RenameAndReparentTaskCascadesDataFlowRefIdsAsync(check, json);
        CheckH15WidePipelineLineagePerformanceAndAccuracy(check);
        await CheckH16Dtsx2CachedInputColumnFacetsAndWriteColumnAsync(check, json);
        CheckM38ExpressionReferenceScanIgnoresQuotedStringLiterals(check);
    }

    private static void CheckC07ComponentCreationClassificationAndUnionAllInputs(Action<bool, string> check)
    {
        var task = new DtsxExecutable
        {
            CreationName = "Microsoft.Pipeline",
            ObjectName = "DFT",
            RefId = @"Package\DFT",
            ExecutableType = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline { Version = "1" }
        };

        var edits = new List<DataFlowComponentEdit>
        {
            new("src1", @"Package\DFT\Src1", "Src1", "Microsoft.OLEDBSource", null),
            new("src2", @"Package\DFT\Src2", "Src2", "Microsoft.OLEDBSource", null),
            new("src3", @"Package\DFT\Src3", "Src3", "Microsoft.OLEDBSource", null),
            new(
                Id: "union1",
                RefId: @"Package\DFT\Union All",
                Name: "Union All",
                ComponentClassId: "Microsoft.UnionAll",
                Description: null,
                InputDetails:
                [
                    new DataFlowInputDetailEdit("u-in-1", "Union All Input 1", @"Package\DFT\Union All.Inputs[Union All Input 1]"),
                    new DataFlowInputDetailEdit("u-in-2", "Union All Input 2", @"Package\DFT\Union All.Inputs[Union All Input 2]"),
                    new DataFlowInputDetailEdit("u-in-3", "Union All Input 3", @"Package\DFT\Union All.Inputs[Union All Input 3]"),
                ]),
            new(
                Id: "script1",
                RefId: @"Package\DFT\Library Script",
                Name: "Library Script",
                ComponentClassId: "Microsoft.ManagedComponentHost",
                Description: null,
                Properties:
                [
                    new DataFlowPropertyEdit("UserComponentTypeName", "Microsoft.SqlServer.Dts.Pipeline.ScriptComponentHost, Microsoft.SqlServer.TxScript, Version=16.0.0.0")
                ]),
            new(
                Id: "ext1",
                RefId: @"Package\DFT\Custom Ext",
                Name: "Custom Ext",
                ComponentClassId: "Microsoft.ManagedComponentHost",
                Description: null,
                Properties:
                [
                    new DataFlowPropertyEdit("UserComponentTypeName", "Acme.Ssis.CustomTransform, Acme.Ssis, Version=1.0.0.0")
                ]),
        };

        var paths = new List<DataFlowPathEdit>
        {
            new("p1", @"Package\DFT.Paths[P1]", "P1", @"Package\DFT\Src1.Outputs[OLE DB Source Output]", @"Package\DFT\Union All.Inputs[Union All Input 1]"),
            new("p2", @"Package\DFT.Paths[P2]", "P2", @"Package\DFT\Src2.Outputs[OLE DB Source Output]", @"Package\DFT\Union All.Inputs[Union All Input 2]"),
            new("p3", @"Package\DFT.Paths[P3]", "P3", @"Package\DFT\Src3.Outputs[OLE DB Source Output]", @"Package\DFT\Union All.Inputs[Union All Input 3]"),
            new("p4", @"Package\DFT.Paths[P4]", "P4", @"Package\DFT\Union All.Outputs[Union All Output]", @"Package\DFT\Library Script.Inputs[Script Component Input]"),
            new("p5", @"Package\DFT.Paths[P5]", "P5", @"Package\DFT\Library Script.Outputs[Script Component Output]", @"Package\DFT\Custom Ext.Inputs[Transform Input]"),
        };

        DataFlowPipelineEditor.MergePipelineEdits(task, edits, paths);
        var pipeline = task.DataFlow!;
        check(pipeline.Components.Count == 6, "C-07: all 6 components created cleanly");
        var union = pipeline.Components.First(c => c.Name == "Union All");
        check(union.Inputs.Count == 3, "C-07: UnionAll preserves all 3 inputs including Input 3");
        var script = pipeline.Components.First(c => c.Name == "Library Script");
        check(DataFlowComponentCatalog.Classify(script).Kind == "ScriptComponent", "C-07: ManagedComponentHost with ScriptComponentHost UserComponentTypeName classifies as ScriptComponent");
        check(script.Inputs.Count >= 1 && script.Outputs.Count >= 1, "C-07: newly created ScriptComponent receives default input and output");
        var ext = pipeline.Components.First(c => c.Name == "Custom Ext");
        check(ext.Inputs.Count >= 1 && ext.Outputs.Count >= 1, "C-07: newly created Extension component receives default input and output");
        check(pipeline.Paths.Count == 5, "C-07: all 5 paths including 3rd UnionAll path survive save intact");
        var analysis = DataFlowLineageEngine.Analyze(pipeline);
        check(!analysis.Diagnostics.Any(d => d.Code == "BROKEN_PATH_ENDPOINT"), $"C-07: DataFlowLineageEngine reports zero BROKEN_PATH_ENDPOINT diagnostics (got {analysis.Diagnostics.Count(d => d.Code == "BROKEN_PATH_ENDPOINT")})");
    }

    private static void CheckC08ComponentRenameIdMatchingAndRefIdCascade(Action<bool, string> check)
    {
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="RenamePkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT" DTS:DTSID="{22222222-2222-2222-2222-222222222222}" DTS:refId="Package\DFT">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="10" refId="Package\DFT\SourceA" name="SourceA" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="11" refId="Package\DFT\SourceA.Outputs[OLE DB Source Output]" name="OLE DB Source Output">
                              <outputColumns>
                                <outputColumn id="12" refId="Package\DFT\SourceA.Outputs[OLE DB Source Output].Columns[Id]" name="Id" lineageId="12" dataType="i4" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="20" refId="Package\DFT\Dest" name="Dest" componentClassID="Microsoft.OLEDBDestination">
                          <inputs>
                            <input id="21" refId="Package\DFT\Dest.Inputs[OLE DB Destination Input]" name="OLE DB Destination Input">
                              <inputColumns>
                                <inputColumn id="22" refId="Package\DFT\Dest.Inputs[OLE DB Destination Input].Columns[Id]" cachedName="Id" lineageId="12" />
                              </inputColumns>
                            </input>
                          </inputs>
                        </component>
                      </components>
                      <paths>
                        <path id="30" refId="Package\DFT.Paths[P1]" name="P1" startId="Package\DFT\SourceA.Outputs[OLE DB Source Output]" endId="Package\DFT\Dest.Inputs[OLE DB Destination Input]" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var task = DataFlowPipelineEditor.FindDataFlowTask(pkg, @"Package\DFT")!;
        var pipeline = task.DataFlow!;

        // Round 2 BE-1(a): Rename SourceA (id=10) -> SourceB AND add brand-new SourceA (id=99) WITH its own output column & wired path in the same save!
        var edits = new List<DataFlowComponentEdit>
        {
            new("10", @"Package\DFT\SourceB", "SourceB", "Microsoft.OLEDBSource", null),
            new("20", @"Package\DFT\Dest", "Dest", "Microsoft.OLEDBDestination", null),
            new(
                Id: "99",
                RefId: @"Package\DFT\SourceA",
                Name: "SourceA",
                ComponentClassId: "Microsoft.OLEDBSource",
                Description: null,
                OutputColumns: [new DataFlowColumnEdit(@"Package\DFT\SourceA.Outputs[OLE DB Source Output].Columns[NewCol]", "NewCol", "i4", null, null, null, null)]),
            new("100", @"Package\DFT\Dest2", "Dest2", "Microsoft.OLEDBDestination", null),
        };
        var paths = new List<DataFlowPathEdit>
        {
            new("30", @"Package\DFT.Paths[P1]", "P1", @"Package\DFT\SourceB.Outputs[OLE DB Source Output]", @"Package\DFT\Dest.Inputs[OLE DB Destination Input]"),
            new("31", @"Package\DFT.Paths[P2]", "P2", @"Package\DFT\SourceA.Outputs[OLE DB Source Output]", @"Package\DFT\Dest2.Inputs[OLE DB Destination Input]"),
        };

        DataFlowPipelineEditor.MergePipelineEdits(task, edits, paths);
        var renamed = pipeline.Components.FirstOrDefault(c => c.Id == "10");
        var added = pipeline.Components.FirstOrDefault(c => c.Id == "99");
        var pathNew = pipeline.Paths.FirstOrDefault(p => p.Id == "31");
        check(renamed is not null && renamed.Name == "SourceB" && renamed.RefId == @"Package\DFT\SourceB", "C-08: existing component matched by Id and renamed to SourceB");
        check(renamed is not null && renamed.Outputs[0].RefId == @"Package\DFT\SourceB.Outputs[OLE DB Source Output]", "C-08: output RefId cascaded to SourceB");
        check(renamed is not null && renamed.Outputs[0].OutputColumns[0].RefId == @"Package\DFT\SourceB.Outputs[OLE DB Source Output].Columns[Id]", "C-08: column RefId cascaded to SourceB");
        check(added is not null && added.Name == "SourceA" && added.RefId == @"Package\DFT\SourceA", "C-08: newly added component reusing old name SourceA does not collide with renamed component");
        check(added is not null && added.Outputs[0].OutputColumns[0].LineageId == @"Package\DFT\SourceA.Outputs[OLE DB Source Output].Columns[NewCol]", "C-08: newly added SourceA output column LineageId is NOT corrupted to SourceB");
        check(pathNew is not null && pathNew.StartId == @"Package\DFT\SourceA.Outputs[OLE DB Source Output]", "C-08: newly wired path from new SourceA is NOT hijacked onto SourceB");
        check(pipeline.Paths.First(p => p.Id == "30").StartId == @"Package\DFT\SourceB.Outputs[OLE DB Source Output]", "C-08: path startId resolves cleanly to renamed SourceB output");

        // Round 2 BE-1(b): Chained rename (SourceB -> StageMid, SourceA -> SourceB) in one save must NOT double-rewrite SourceA's refs to StageMid!
        var chainXml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="ChainPkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT" DTS:DTSID="{22222222-2222-2222-2222-222222222223}" DTS:refId="Package\DFT">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT\A" name="A" componentClassID="Microsoft.OLEDBSource">
                          <outputs><output id="11" refId="Package\DFT\A.Outputs[Out]" name="Out"><outputColumns><outputColumn id="12" refId="Package\DFT\A.Outputs[Out].Columns[CA]" name="CA" lineageId="Package\DFT\A.Outputs[Out].Columns[CA]" dataType="i4" /></outputColumns></output></outputs>
                        </component>
                        <component id="2" refId="Package\DFT\B" name="B" componentClassID="Microsoft.OLEDBSource">
                          <outputs><output id="21" refId="Package\DFT\B.Outputs[Out]" name="Out"><outputColumns><outputColumn id="22" refId="Package\DFT\B.Outputs[Out].Columns[CB]" name="CB" lineageId="Package\DFT\B.Outputs[Out].Columns[CB]" dataType="i4" /></outputColumns></output></outputs>
                        </component>
                        <component id="3" refId="Package\DFT\Sink" name="Sink" componentClassID="Microsoft.UnionAll">
                          <inputs>
                            <input id="31" refId="Package\DFT\Sink.Inputs[In1]" name="In1"><inputColumns><inputColumn id="32" cachedName="CA" lineageId="Package\DFT\A.Outputs[Out].Columns[CA]" /></inputColumns></input>
                            <input id="33" refId="Package\DFT\Sink.Inputs[In2]" name="In2"><inputColumns><inputColumn id="34" cachedName="CB" lineageId="Package\DFT\B.Outputs[Out].Columns[CB]" /></inputColumns></input>
                          </inputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" refId="Package\DFT.Paths[P1]" name="P1" startId="Package\DFT\A.Outputs[Out]" endId="Package\DFT\Sink.Inputs[In1]" />
                        <path id="p2" refId="Package\DFT.Paths[P2]" name="P2" startId="Package\DFT\B.Outputs[Out]" endId="Package\DFT\Sink.Inputs[In2]" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;
        var chainPkg = DtsxSerializer.Parse(chainXml);
        var chainTask = DataFlowPipelineEditor.FindDataFlowTask(chainPkg, @"Package\DFT")!;
        DataFlowPipelineEditor.MergePipelineEdits(
            chainTask,
            [
                new("1", @"Package\DFT\B", "B", "Microsoft.OLEDBSource", null),
                new("2", @"Package\DFT\C", "C", "Microsoft.OLEDBSource", null),
                new("3", @"Package\DFT\Sink", "Sink", "Microsoft.UnionAll", null),
            ],
            [
                new("p1", @"Package\DFT.Paths[P1]", "P1", @"Package\DFT\A.Outputs[Out]", @"Package\DFT\Sink.Inputs[In1]"),
                new("p2", @"Package\DFT.Paths[P2]", "P2", @"Package\DFT\B.Outputs[Out]", @"Package\DFT\Sink.Inputs[In2]"),
            ]);
        var chainDf = chainTask.DataFlow!;
        var comp1 = chainDf.Components.First(c => c.Id == "1");
        var comp2 = chainDf.Components.First(c => c.Id == "2");
        var sink = chainDf.Components.First(c => c.Id == "3");
        var cp1 = chainDf.Paths.First(p => p.Id == "p1");
        var cp2 = chainDf.Paths.First(p => p.Id == "p2");
        check(comp1.Outputs[0].OutputColumns[0].LineageId == @"Package\DFT\B.Outputs[Out].Columns[CA]", "C-08: chained rename A->B, B->C rewrites comp1 own OutputColumn LineageId once to B (not C)");
        check(comp2.Outputs[0].OutputColumns[0].LineageId == @"Package\DFT\C.Outputs[Out].Columns[CB]", "C-08: chained rename A->B, B->C rewrites comp2 own OutputColumn LineageId cleanly to C");
        check(sink.Inputs[0].InputColumns[0].LineageId == @"Package\DFT\B.Outputs[Out].Columns[CA]", "C-08: chained rename A->B, B->C rewrites A's downstream lineageId once to B (not C)");
        check(sink.Inputs[1].InputColumns[0].LineageId == @"Package\DFT\C.Outputs[Out].Columns[CB]", "C-08: chained rename A->B, B->C rewrites B's downstream lineageId cleanly to C");
        check(cp1.StartId == @"Package\DFT\B.Outputs[Out]", "C-08: chained rename A->B, B->C remaps existing path p1 StartId to B");
        check(cp2.StartId == @"Package\DFT\C.Outputs[Out]", "C-08: chained rename A->B, B->C remaps existing path p2 StartId to C (not skipped by liveEndpoints)");
        var chainAnalysis = DataFlowLineageEngine.Analyze(chainDf);
        check(chainAnalysis.Diagnostics.Count == 0, $"C-08: chained rename A->B, B->C produces zero lineage diagnostics (got {chainAnalysis.Diagnostics.Count})");

        // UI-018: a component whose name starts with the renamed one's and a dot is another component, and keeps its columns and paths.
        var dottedTask = DataFlowPipelineEditor.FindDataFlowTask(DtsxSerializer.Parse(chainXml.Replace(@"DFT\B", @"DFT\A.v2", StringComparison.Ordinal)), @"Package\DFT")!;
        DataFlowPipelineEditor.MergePipelineEdits(
            dottedTask,
            [
                new("1", @"Package\DFT\Extract", "Extract", "Microsoft.OLEDBSource", null),
                new("2", @"Package\DFT\A.v2", "A.v2", "Microsoft.OLEDBSource", null),
                new("3", @"Package\DFT\Sink", "Sink", "Microsoft.UnionAll", null),
            ],
            [
                new("p1", @"Package\DFT.Paths[P1]", "P1", @"Package\DFT\Extract.Outputs[Out]", @"Package\DFT\Sink.Inputs[In1]"),
                new("p2", @"Package\DFT.Paths[P2]", "P2", @"Package\DFT\A.v2.Outputs[Out]", @"Package\DFT\Sink.Inputs[In2]"),
            ]);
        var dottedDf = dottedTask.DataFlow!;
        var dottedSink = dottedDf.Components.First(c => c.Id == "3");
        check(dottedSink.Inputs[0].InputColumns[0].LineageId == @"Package\DFT\Extract.Outputs[Out].Columns[CA]", "UI-018: what reads the renamed component follows it");
        check(dottedSink.Inputs[1].InputColumns[0].LineageId == @"Package\DFT\A.v2.Outputs[Out].Columns[CB]"
            && dottedDf.Components.First(c => c.Id == "2").Outputs[0].OutputColumns[0].LineageId == @"Package\DFT\A.v2.Outputs[Out].Columns[CB]"
            && dottedDf.Paths.First(p => p.Id == "p2").StartId == @"Package\DFT\A.v2.Outputs[Out]",
            "UI-018: renaming A leaves the columns and paths of A.v2 as they are");

        // A component renamed before its first save leaves its first name free, also in a package where an earlier version kept that name as its id.
        const string first = @"Package\DFT\Script Component", clean = @"Package\DFT\Clean";
        foreach (var staleId in new[] { false, true })
        {
            var flow = new DtsxExecutable { ObjectName = "DFT", RefId = @"Package\DFT", CreationName = "Microsoft.Pipeline", DataFlow = new DtsxDataFlowPipeline() };
            DataFlowPipelineEditor.MergePipelineEdits(flow, [new(first, clean, "Clean", "Microsoft.RowCount", null)], []);
            var kept = flow.DataFlow.Components.Single();
            if (staleId) kept.Id = first;
            DataFlowPipelineEditor.MergePipelineEdits(flow, [new(first, first, "Script Component", "Microsoft.RowCount", null), new(clean, clean, "Clean", "Microsoft.RowCount", null)], []);
            var ids = string.Join(", ", flow.DataFlow.Components.Select(c => $"{c.Name}={c.Id}"));
            check(ids == $"Script Component={first}, Clean={clean}" && ReferenceEquals(flow.DataFlow.Components[1], kept),
                $"A new component can take the first name of one renamed before its first save{(staleId ? ", also from an earlier version" : "")}, not {ids}");
        }

        // Round 2 BE-2: Omitted RefId on a new component colliding with an explicit RefId must be rejected by effective RefId uniqueness check
        var threwDuplicate = false;
        try
        {
            DataFlowPipelineEditor.MergePipelineEdits(
                task,
                [
                    new("10", @"Package\DFT\Dup", "Dup", "Microsoft.OLEDBSource", null),
                    new("101", "", "Dup", "Microsoft.OLEDBDestination", null),
                ],
                []);
        }
        catch (SsisCoreException)
        {
            threwDuplicate = true;
        }
        check(threwDuplicate, "C-08: duplicate effective component RefId (including omitted RefId) rejected with SsisCoreException");

        var threwDupPath = false;
        try
        {
            DataFlowPipelineEditor.MergePipelineEdits(
                task,
                [
                    new("10", @"Package\DFT\SourceB", "SourceB", "Microsoft.OLEDBSource", null),
                    new("20", @"Package\DFT\Dest", "Dest", "Microsoft.OLEDBDestination", null),
                ],
                [
                    new("p-dup-1", @"Package\DFT.Paths[Same]", "Same", @"Package\DFT\SourceB.Outputs[OLE DB Source Output]", @"Package\DFT\Dest.Inputs[OLE DB Destination Input]"),
                    new("p-dup-2", "", "Same", @"Package\DFT\SourceB.Outputs[OLE DB Source Output]", @"Package\DFT\Dest.Inputs[OLE DB Destination Input]"),
                ]);
        }
        catch (SsisCoreException)
        {
            threwDupPath = true;
        }
        check(threwDupPath, "C-08: duplicate effective path RefId (including omitted RefId) rejected with SsisCoreException");
    }

    private static async Task CheckC10ConcurrentPackageAndDataFlowSavesSerializedAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-ssis-wave3-c10-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        try
        {
            var dtsxPath = Path.Combine(dir, "Concurrent.dtsx");
            var xml = """
                <?xml version="1.0"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="Concurrent" DTS:DTSID="{33333333-3333-3333-3333-333333333333}" DTS:refId="Package" DTS:ProtectionLevel="0">
                  <DTS:Executables>
                    <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Main" DTS:DTSID="{44444444-4444-4444-4444-444444444444}" DTS:refId="Package\DFT Main">
                      <DTS:ObjectData>
                        <pipeline version="1">
                          <components>
                            <component id="1" refId="Package\DFT Main\Source" name="Source" componentClassID="Microsoft.OLEDBSource">
                              <outputs>
                                <output id="10" refId="Package\DFT Main\Source.Outputs[OLE DB Source Output]" name="OLE DB Source Output" />
                              </outputs>
                            </component>
                          </components>
                        </pipeline>
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """;
            await File.WriteAllTextAsync(dtsxPath, xml);

            var state = new SsisStudioWorkspaceState();
            var dispatcher = new SsisStudioDispatcher(state);
            var graph = (SsisStudioLoadPackageGraphResult)await dispatcher.DispatchAsync(
                "ssisStudio.loadPackageGraph",
                JsonSerializer.SerializeToElement(new { rootPath = dir, packagePath = dtsxPath }, json),
                json,
                CancellationToken.None);

            var tasks = new List<Task>();
            for (var i = 0; i < 4; i++)
            {
                var idx = i;
                tasks.Add(Task.Run(async () =>
                {
                    await dispatcher.DispatchAsync(
                        "ssisStudio.savePackageLayout",
                        JsonSerializer.SerializeToElement(new
                        {
                            rootPath = dir,
                            packagePath = dtsxPath,
                            layout = new
                            {
                                schemaVersion = 1,
                                packageName = "Concurrent",
                                seededFromDesignTime = false,
                                controlFlow = new
                                {
                                    nodes = new Dictionary<string, object>
                                    {
                                        [@"Package\DFT Main"] = new { x = 100 + idx * 10, y = 80, width = 228, height = 64 }
                                    },
                                    annotations = Array.Empty<object>()
                                },
                                dataFlows = new Dictionary<string, object>(),
                                eventHandlers = new Dictionary<string, object>()
                            }
                        }, json),
                        json,
                        CancellationToken.None);
                }));

                tasks.Add(Task.Run(async () =>
                {
                    await dispatcher.DispatchAsync(
                        "ssisStudio.saveDataFlow",
                        JsonSerializer.SerializeToElement(new
                        {
                            rootPath = dir,
                            packagePath = dtsxPath,
                            taskId = graph.Executables[0].Id,
                            components = new[]
                            {
                                new
                                {
                                    id = "1",
                                    refId = @"Package\DFT Main\Source",
                                    name = "Source",
                                    componentClassId = "Microsoft.OLEDBSource"
                                }
                            },
                            paths = Array.Empty<object>(),
                            cleanGitMode = true
                        }, json),
                        json,
                        CancellationToken.None);
                }));
            }

            await Task.WhenAll(tasks);
            var reloaded = DtsxSerializer.Parse(await File.ReadAllTextAsync(dtsxPath));
            check(reloaded.Executables.Count == 1 && reloaded.Executables[0].DataFlow?.Components.Count == 1, "C-10: 8 concurrent saves serialize cleanly via per-path locks without IOException or XML corruption");
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch { }
        }
    }

    private static async Task CheckH10RenameAndReparentTaskCascadesDataFlowRefIdsAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-ssis-wave3-h10-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        try
        {
            var dtsxPath = Path.Combine(dir, "RenameDft.dtsx");
            var xml = """
                <?xml version="1.0"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="RenameDft" DTS:DTSID="{55555555-5555-5555-5555-555555555555}" DTS:refId="Package" DTS:ProtectionLevel="0">
                  <DTS:Executables>
                    <DTS:Executable DTS:CreationName="Microsoft.Pipeline" DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="Load Orders" DTS:DTSID="{66666666-6666-6666-6666-666666666666}" DTS:refId="Package\Load Orders">
                      <DTS:ObjectData>
                        <pipeline version="1">
                          <components>
                            <component id="1" refId="Package\Load Orders\Src" name="Src" componentClassID="Microsoft.OLEDBSource">
                              <connections>
                                <connection id="10" refId="Package\Load Orders\Src.Connections[OleDbConnection]" name="OleDbConnection" connectionManagerID="Package.ConnectionManagers[DB]" />
                              </connections>
                              <outputs>
                                <output id="11" refId="Package\Load Orders\Src.Outputs[Out]" name="Out">
                                  <outputColumns>
                                    <outputColumn id="12" refId="Package\Load Orders\Src.Outputs[Out].Columns[OrderId]" name="OrderId" lineageId="Package\Load Orders\Src.Outputs[Out].Columns[OrderId]" dataType="i4" />
                                  </outputColumns>
                                </output>
                              </outputs>
                            </component>
                            <component id="2" refId="Package\Load Orders\Dst" name="Dst" componentClassID="Microsoft.OLEDBDestination">
                              <inputs>
                                <input id="21" refId="Package\Load Orders\Dst.Inputs[In]" name="In">
                                  <inputColumns>
                                    <inputColumn id="22" refId="Package\Load Orders\Dst.Inputs[In].Columns[OrderId]" cachedName="OrderId" lineageId="Package\Load Orders\Src.Outputs[Out].Columns[OrderId]" />
                                  </inputColumns>
                                </input>
                              </inputs>
                            </component>
                          </components>
                          <paths>
                            <path id="30" refId="Package\Load Orders.Paths[Flow]" name="Flow" startId="Package\Load Orders\Src.Outputs[Out]" endId="Package\Load Orders\Dst.Inputs[In]" />
                          </paths>
                        </pipeline>
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """;
            await File.WriteAllTextAsync(dtsxPath, xml);

            var state = new SsisStudioWorkspaceState();
            var dispatcher = new SsisStudioDispatcher(state);
            var graph = (SsisStudioLoadPackageGraphResult)await dispatcher.DispatchAsync(
                "ssisStudio.loadPackageGraph",
                JsonSerializer.SerializeToElement(new { rootPath = dir, packagePath = dtsxPath }, json),
                json,
                CancellationToken.None);

            var dft = graph.Executables[0];
            var renamedDft = dft with
            {
                ObjectName = "Load Orders v2",
                RefId = @"Package\Load Orders v2"
            };

            await dispatcher.DispatchAsync(
                "ssisStudio.savePackageGraph",
                JsonSerializer.SerializeToElement(new
                {
                    rootPath = dir,
                    packagePath = dtsxPath,
                    executables = new[] { renamedDft },
                    precedenceConstraints = graph.PrecedenceConstraints,
                    eventHandlers = graph.EventHandlers,
                    layout = graph.Layout,
                    cleanGitMode = true
                }, json),
                json,
                CancellationToken.None);

            var reloaded = DtsxSerializer.Parse(await File.ReadAllTextAsync(dtsxPath));
            var pipeline = reloaded.Executables[0].DataFlow!;
            var src = pipeline.Components[0];
            var dst = pipeline.Components[1];
            var path = pipeline.Paths[0];
            check(src.RefId == @"Package\Load Orders v2\Src", "H-10: component RefId cascaded on task rename");
            check(src.Connections[0].RefId == @"Package\Load Orders v2\Src.Connections[OleDbConnection]", "H-10: component connection RefId cascaded");
            check(src.Outputs[0].RefId == @"Package\Load Orders v2\Src.Outputs[Out]", "H-10: output RefId cascaded");
            check(src.Outputs[0].OutputColumns[0].LineageId == @"Package\Load Orders v2\Src.Outputs[Out].Columns[OrderId]", "H-10: DTSX2 RefId-based output column lineageId cascaded");
            check(dst.Inputs[0].InputColumns[0].LineageId == @"Package\Load Orders v2\Src.Outputs[Out].Columns[OrderId]", "H-10: DTSX2 input column lineageId cascaded");
            check(path.RefId == @"Package\Load Orders v2.Paths[Flow]" && path.StartId == @"Package\Load Orders v2\Src.Outputs[Out]" && path.EndId == @"Package\Load Orders v2\Dst.Inputs[In]", "H-10: path RefId/StartId/EndId cascaded in lockstep");
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch { }
        }
    }

    private static void CheckH15WidePipelineLineagePerformanceAndAccuracy(Action<bool, string> check)
    {
        const int cols = 150;
        var pipeline = new DtsxDataFlowPipeline { Version = "1" };

        var src = new DtsxPipelineComponent { Id = "1", RefId = @"Package\DFT\Source", Name = "Source", ComponentClassId = "Microsoft.OLEDBSource" };
        var srcOut = new DtsxComponentOutput { Id = "10", RefId = @"Package\DFT\Source.Outputs[Out]", Name = "Out" };
        for (var i = 0; i < cols; i++)
            srcOut.OutputColumns.Add(new DtsxPipelineColumn { Id = $"100{i}", Name = $"Col_{i}", LineageId = $"{1000 + i}", DataType = "wstr", Length = 50 });
        src.Outputs.Add(srcOut);
        pipeline.Components.Add(src);

        var lkp = new DtsxPipelineComponent { Id = "2", RefId = @"Package\DFT\Lookup", Name = "Lookup", ComponentClassId = "Microsoft.Lookup" };
        var lkpIn = new DtsxComponentInput { Id = "20", RefId = @"Package\DFT\Lookup.Inputs[In]", Name = "In" };
        for (var i = 0; i < 15; i++)
        {
            var ic = new DtsxPipelineColumn { Id = $"200{i}", Name = $"Col_{i}", LineageId = $"{1000 + i}", DataType = "wstr", Length = 50 };
            ic.UnknownElements.Add(new XElement("properties",
                new XElement("property", new XAttribute("name", "JoinToReferenceColumn"), $"Ref_{i}")));
            lkpIn.InputColumns.Add(ic);
        }
        var lkpOut = new DtsxComponentOutput { Id = "21", RefId = @"Package\DFT\Lookup.Outputs[Match]", Name = "Match", SynchronousInputId = "20" };
        for (var i = 0; i < 40; i++)
            lkpOut.OutputColumns.Add(new DtsxPipelineColumn { Id = $"210{i}", Name = $"Lkp_{i}", LineageId = $"{2000 + i}", DataType = "wstr", Length = 50 });
        lkp.Inputs.Add(lkpIn);
        lkp.Outputs.Add(lkpOut);
        pipeline.Components.Add(lkp);

        var sc1 = new DtsxPipelineComponent { Id = "3", RefId = @"Package\DFT\Script1", Name = "Script1", ComponentClassId = "Microsoft.ManagedComponentHost" };
        sc1.Properties.Add(new DtsxComponentProperty { Name = "UserComponentTypeName", Value = "Microsoft.SqlServer.Dts.Pipeline.ScriptComponentHost" });
        var sc1In = new DtsxComponentInput { Id = "30", RefId = @"Package\DFT\Script1.Inputs[In]", Name = "In" };
        for (var i = 0; i < cols; i++)
            sc1In.InputColumns.Add(new DtsxPipelineColumn { Id = $"300{i}", Name = $"Col_{i}", LineageId = $"{1000 + i}", DataType = "wstr", Length = 50 });
        var sc1Out = new DtsxComponentOutput { Id = "31", RefId = @"Package\DFT\Script1.Outputs[Out]", Name = "Out", SynchronousInputId = "30" };
        for (var i = 0; i < cols; i++)
            sc1Out.OutputColumns.Add(new DtsxPipelineColumn { Id = $"310{i}", Name = $"S1_{i}", LineageId = $"{3000 + i}", DataType = "wstr", Length = 100 });
        sc1.Inputs.Add(sc1In);
        sc1.Outputs.Add(sc1Out);
        pipeline.Components.Add(sc1);

        var sc2 = new DtsxPipelineComponent { Id = "4", RefId = @"Package\DFT\Script2", Name = "Script2", ComponentClassId = "Microsoft.ManagedComponentHost" };
        sc2.Properties.Add(new DtsxComponentProperty { Name = "UserComponentTypeName", Value = "Microsoft.SqlServer.Dts.Pipeline.ScriptComponentHost" });
        var sc2In = new DtsxComponentInput { Id = "40", RefId = @"Package\DFT\Script2.Inputs[In]", Name = "In" };
        for (var i = 0; i < cols; i++)
            sc2In.InputColumns.Add(new DtsxPipelineColumn { Id = $"400{i}", Name = $"S1_{i}", LineageId = $"{3000 + i}", DataType = "wstr", Length = 100 });
        var sc2Out = new DtsxComponentOutput { Id = "41", RefId = @"Package\DFT\Script2.Outputs[Out]", Name = "Out", SynchronousInputId = "40" };
        for (var i = 0; i < cols; i++)
            sc2Out.OutputColumns.Add(new DtsxPipelineColumn { Id = $"410{i}", Name = $"S2_{i}", LineageId = $"{4000 + i}", DataType = "wstr", Length = 100 });
        sc2.Inputs.Add(sc2In);
        sc2.Outputs.Add(sc2Out);
        pipeline.Components.Add(sc2);

        var dst = new DtsxPipelineComponent { Id = "5", RefId = @"Package\DFT\Dest", Name = "Dest", ComponentClassId = "Microsoft.OLEDBDestination" };
        var dstIn = new DtsxComponentInput { Id = "50", RefId = @"Package\DFT\Dest.Inputs[In]", Name = "In" };
        for (var i = 0; i < cols; i++)
            dstIn.InputColumns.Add(new DtsxPipelineColumn { Id = $"500{i}", Name = $"S2_{i}", LineageId = $"{4000 + i}", DataType = "wstr", Length = 100 });
        dst.Inputs.Add(dstIn);
        pipeline.Components.Add(dst);

        pipeline.Paths.Add(new DtsxPipelinePath { Id = "p1", Name = "P1", StartId = "10", EndId = "20" });
        pipeline.Paths.Add(new DtsxPipelinePath { Id = "p2", Name = "P2", StartId = "21", EndId = "30" });
        pipeline.Paths.Add(new DtsxPipelinePath { Id = "p3", Name = "P3", StartId = "31", EndId = "40" });
        pipeline.Paths.Add(new DtsxPipelinePath { Id = "p4", Name = "P4", StartId = "41", EndId = "50" });

        // Up to three timed runs after a warm-up, until one is under the bound: one run beside the other offline lanes on a
        // 3-CPU runner can lose a second to them.
        var analysis = DataFlowLineageEngine.Analyze(pipeline);
        var fastestMs = long.MaxValue;
        for (var run = 0; run < 3 && fastestMs >= 2000; run++)
        {
            var sw = Stopwatch.StartNew();
            analysis = DataFlowLineageEngine.Analyze(pipeline);
            fastestMs = Math.Min(fastestMs, sw.ElapsedMilliseconds);
        }

        check(analysis.TracesByLineageId.Count == cols + 40 + cols + cols, $"H-15: all {cols * 3 + 40} column traces produced accurately (got {analysis.TracesByLineageId.Count})");
        check(analysis.TracesByLineageId.TryGetValue("3000", out var s1Trace) && s1Trace.Hops.Any(h => h.ComponentName == "Source") && s1Trace.Hops.Any(h => h.ComponentName == "Script2"), "H-15: Script1 column trace includes upstream Source and downstream Script2 hops");
        check(analysis.TracesByLineageId.TryGetValue("4000", out var s2Trace) && s2Trace.Hops.Any(h => h.ComponentName == "Script1") && s2Trace.Hops.Any(h => h.ComponentName == "Dest"), "H-15: Script2 column trace includes upstream Script1 and downstream Dest hops");
        check(fastestMs < 2000, $"H-15: 150-column wide pipeline lineage analysis stays fast (fastest of up to 3 runs {fastestMs} ms < 2000 ms)");
    }

    private static async Task CheckH16Dtsx2CachedInputColumnFacetsAndWriteColumnAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-ssis-wave3-h16-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(dir);
        try
        {
            var dtsxPath = Path.Combine(dir, "CachedInput.dtsx");
            var xml = """
                <?xml version="1.0"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="CachedInput" DTS:DTSID="{77777777-7777-7777-7777-777777777777}" DTS:refId="Package" DTS:ProtectionLevel="0">
                  <DTS:Executables>
                    <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Cached" DTS:DTSID="{88888888-8888-8888-8888-888888888888}" DTS:refId="Package\DFT Cached">
                      <DTS:ObjectData>
                        <pipeline version="1">
                          <components>
                            <component id="1" refId="Package\DFT Cached\Src" name="Src" componentClassID="Microsoft.OLEDBSource">
                              <outputs>
                                <output id="10" refId="Package\DFT Cached\Src.Outputs[Out]" name="Out">
                                  <outputColumns>
                                    <outputColumn id="11" name="FullName" lineageId="100" dataType="wstr" length="200" />
                                  </outputColumns>
                                </output>
                              </outputs>
                            </component>
                            <component id="2" refId="Package\DFT Cached\Dst" name="Dst" componentClassID="Microsoft.OLEDBDestination">
                              <inputs>
                                <input id="20" refId="Package\DFT Cached\Dst.Inputs[In]" name="In">
                                  <inputColumns>
                                    <inputColumn id="21" cachedName="FullName" cachedDataType="wstr" cachedLength="50" lineageId="100" />
                                  </inputColumns>
                                </input>
                              </inputs>
                            </component>
                          </components>
                          <paths>
                            <path id="30" name="P1" startId="10" endId="20" />
                          </paths>
                        </pipeline>
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """;
            await File.WriteAllTextAsync(dtsxPath, xml);

            var pkg = DtsxSerializer.Parse(xml);
            var analysis = DataFlowLineageEngine.Analyze(pkg.Executables[0].DataFlow!);
            check(analysis.Diagnostics.Any(d => d.Code == "TYPE_NARROWING" && d.ComponentId == @"Package\DFT Cached\Dst"), "H-16: DataFlowLineageEngine resolves cachedDataType/cachedLength on DTSX2 inputColumn and flags TYPE_NARROWING");

            var state = new SsisStudioWorkspaceState();
            var dispatcher = new SsisStudioDispatcher(state);
            var dfGraph = (SsisStudioLoadDataFlowResult)await dispatcher.DispatchAsync(
                "ssisStudio.loadDataFlow",
                JsonSerializer.SerializeToElement(new { rootPath = dir, packagePath = dtsxPath, taskId = @"Package\DFT Cached" }, json),
                json,
                CancellationToken.None);
            var dstDto = dfGraph.Components.First(c => c.Name == "Dst");
            var inColDto = dstDto.InputDetails![0].InputColumns![0];
            check(inColDto.DataType == "wstr" && inColDto.Length == 50, $"H-16: MapColumnDetailDto preserves cachedDataType/cachedLength (got {inColDto.DataType}({inColDto.Length}))");

            var inCol = pkg.Executables[0].DataFlow!.Components[1].Inputs[0].InputColumns[0];
            inCol.DataType = "i4";
            inCol.Length = null;
            // Round 2 BE-3: DataFlowSchemaPropagator.Plan must NOT resurrect stale cachedLength=50 after DataType changed to i4
            var propPlan = DataFlowSchemaPropagator.Plan(pkg.Executables[0].DataFlow!, @"Package\DFT Cached\Src");
            var dstChange = propPlan.Changes.FirstOrDefault(c => c.ComponentId == @"Package\DFT Cached\Dst");
            check(dstChange is null || dstChange.BeforeType?.Contains("50", StringComparison.Ordinal) != true, $"H-16: DataFlowSchemaPropagator does not resurrect stale cachedLength=50 after explicit DataType change to i4 (beforeType={dstChange?.BeforeType})");
            var rewritten = DtsxSerializer.Write(pkg);
            check(rewritten.Contains("cachedDataType=\"i4\"", StringComparison.Ordinal), "H-16: WriteColumn writes updated cachedDataType=\"i4\"");
            check(!rewritten.Contains("cachedLength=\"50\"", StringComparison.Ordinal), "H-16: WriteColumn does NOT resurrect stale cachedLength=\"50\" when DataType changed to i4");
        }
        finally
        {
            try { Directory.Delete(dir, recursive: true); } catch { }
        }
    }

    private static void CheckM38ExpressionReferenceScanIgnoresQuotedStringLiterals(Action<bool, string> check)
    {
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="ExprPkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Expr" DTS:DTSID="{99999999-9999-9999-9999-999999999999}" DTS:refId="Package\DFT Expr">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT Expr\Src" name="Src" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="10" refId="Package\DFT Expr\Src.Outputs[Out]" name="Out">
                              <outputColumns>
                                <outputColumn id="11" name="KeepCol" lineageId="100" dataType="wstr" length="50" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="2" refId="Package\DFT Expr\Der" name="Der" componentClassID="Microsoft.DerivedColumn">
                          <inputs>
                            <input id="20" refId="Package\DFT Expr\Der.Inputs[In]" name="In">
                              <inputColumns>
                                <inputColumn id="21" cachedName="KeepCol" cachedDataType="wstr" cachedLength="50" lineageId="100" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="22" refId="Package\DFT Expr\Der.Outputs[Out]" name="Out" synchronousInputId="20">
                              <outputColumns>
                                <outputColumn id="23" name="LiteralOnly" lineageId="200" dataType="wstr" length="100">
                                  <properties>
                                    <property name="Expression">"[RemovedCol] and #{999} and " + @[User::RemovedCol]</property>
                                    <property name="FriendlyExpression">"[RemovedCol] and " + @[User::RemovedCol]</property>
                                  </properties>
                                </outputColumn>
                                <outputColumn id="24" name="RealRef" lineageId="201" dataType="wstr" length="100">
                                  <properties>
                                    <property name="Expression">UPPER(#{999})</property>
                                    <property name="FriendlyExpression">UPPER([RemovedCol])</property>
                                  </properties>
                                </outputColumn>
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                      </components>
                      <paths>
                        <path id="30" name="P1" startId="10" endId="20" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var pipeline = DataFlowPipelineEditor.FindDataFlowTask(pkg, @"Package\DFT Expr")!.DataFlow!;
        var prevCols = new List<SchemaColumnSnapshot>
        {
            new("100", "KeepCol", "wstr", 50, null, null, null),
            new("999", "RemovedCol", "wstr", 50, null, null, null),
        };

        var plan = DataFlowSchemaPropagator.Plan(pipeline, @"Package\DFT Expr\Src", prevCols);
        var literalWarnings = plan.Changes.Where(c => c.ColumnName == "LiteralOnly" && (c.ChangeKind == SchemaPropagationChangeKinds.DerivedExpressionReview || c.ChangeKind == SchemaPropagationChangeKinds.BreakingRemovedColumn)).ToList();
        var realWarnings = plan.Changes.Where(c => c.ColumnName == "RealRef" && (c.ChangeKind == SchemaPropagationChangeKinds.DerivedExpressionReview || c.ChangeKind == SchemaPropagationChangeKinds.BreakingRemovedColumn)).ToList();

        check(literalWarnings.Count == 0, $"M-38: quoted string literals \"[RemovedCol]\" / \"#{{999}}\" and @[User::RemovedCol] are NOT falsely flagged (got {literalWarnings.Count})");
        check(realWarnings.Count == 1, $"M-38: real removed column reference outside string literals IS flagged (got {realWarnings.Count})");
    }
}
