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
            new("p4", @"Package\DFT.Paths[P4]", "P4", @"Package\DFT\Union All.Outputs[Union All Output 1]", @"Package\DFT\Library Script.Inputs[Input 0]"),
            new("p5", @"Package\DFT.Paths[P5]", "P5", @"Package\DFT\Library Script.Outputs[Output 0]", @"Package\DFT\Custom Ext.Inputs[Input]"),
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

        var edits = new List<DataFlowComponentEdit>
        {
            new("10", @"Package\DFT\SourceB", "SourceB", "Microsoft.OLEDBSource", null),
            new("20", @"Package\DFT\Dest", "Dest", "Microsoft.OLEDBDestination", null),
            new("99", @"Package\DFT\SourceA", "SourceA", "Microsoft.OLEDBSource", null),
        };
        var paths = new List<DataFlowPathEdit>
        {
            new("30", @"Package\DFT.Paths[P1]", "P1", @"Package\DFT\SourceB.Outputs[OLE DB Source Output]", @"Package\DFT\Dest.Inputs[OLE DB Destination Input]"),
        };

        DataFlowPipelineEditor.MergePipelineEdits(task, edits, paths);
        var renamed = pipeline.Components.FirstOrDefault(c => c.Id == "10");
        var added = pipeline.Components.FirstOrDefault(c => c.Id == "99");
        check(renamed is not null && renamed.Name == "SourceB" && renamed.RefId == @"Package\DFT\SourceB", "C-08: existing component matched by Id and renamed to SourceB");
        check(renamed is not null && renamed.Outputs[0].RefId == @"Package\DFT\SourceB.Outputs[OLE DB Source Output]", "C-08: output RefId cascaded to SourceB");
        check(renamed is not null && renamed.Outputs[0].OutputColumns[0].RefId == @"Package\DFT\SourceB.Outputs[OLE DB Source Output].Columns[Id]", "C-08: column RefId cascaded to SourceB");
        check(added is not null && added.Name == "SourceA" && added.RefId == @"Package\DFT\SourceA", "C-08: newly added component reusing old name SourceA does not collide with renamed component");
        check(pipeline.Paths.Count == 1 && pipeline.Paths[0].StartId == @"Package\DFT\SourceB.Outputs[OLE DB Source Output]", "C-08: path startId resolves cleanly to renamed SourceB output");

        var threwDuplicate = false;
        try
        {
            DataFlowPipelineEditor.MergePipelineEdits(
                task,
                [
                    new("10", @"Package\DFT\Dup", "Dup", "Microsoft.OLEDBSource", null),
                    new("20", @"Package\DFT\Dup", "Dup", "Microsoft.OLEDBDestination", null),
                ],
                []);
        }
        catch (SsisCoreException)
        {
            threwDuplicate = true;
        }
        check(threwDuplicate, "C-08: duplicate component RefId in edit payload rejected with SsisCoreException");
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

        _ = DataFlowLineageEngine.Analyze(pipeline);
        var sw = Stopwatch.StartNew();
        var analysis = DataFlowLineageEngine.Analyze(pipeline);
        sw.Stop();

        check(analysis.TracesByLineageId.Count == cols + 40 + cols + cols, $"H-15: all {cols * 3 + 40} column traces produced accurately (got {analysis.TracesByLineageId.Count})");
        check(analysis.TracesByLineageId.TryGetValue("3000", out var s1Trace) && s1Trace.Hops.Any(h => h.ComponentName == "Source") && s1Trace.Hops.Any(h => h.ComponentName == "Script2"), "H-15: Script1 column trace includes upstream Source and downstream Script2 hops");
        check(analysis.TracesByLineageId.TryGetValue("4000", out var s2Trace) && s2Trace.Hops.Any(h => h.ComponentName == "Script1") && s2Trace.Hops.Any(h => h.ComponentName == "Dest"), "H-15: Script2 column trace includes upstream Script1 and downstream Dest hops");
        check(sw.ElapsedMilliseconds < 2000, $"H-15: 150-column wide pipeline lineage analysis stays fast ({sw.ElapsedMilliseconds} ms < 2000 ms)");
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
