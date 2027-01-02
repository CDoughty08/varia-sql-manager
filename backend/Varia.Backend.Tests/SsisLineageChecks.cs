using System.Text.Json;
using System.Xml.Linq;
using Varia.Backend.Protocol;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.DataFlow;

namespace Varia.Backend.Tests;

internal static class SsisLineageChecks
{
    public const string Argument = "--ssis-lineage-checks";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        CheckDispatchAndProvidersParity(check);
        CheckSqlTemplatesAndLint(check);
        CheckUpstreamDownstreamRenamesAndErrorBranches(check);
        CheckUnionAllAggregateSortAndScriptLineage(check);
        CheckCycleDetectionAndBrokenDiagnostics(check);
        CheckSharedColumnFlow(check);
        CheckPipelineEditorPreservesUnknownXml(check);
        CheckDestinationColumnIdentity(check);
        CheckDestinationLineageIdentity(check);
        CheckNativeDataFlowMetadata(check);
        CheckAdoNetToolboxMetadata(check);
        await CheckLookupDispositionAsync(check, json);
        CheckToolboxAdapters(check);
        CheckFlatFileFirstRefresh(check);
        await CheckLoadSaveAndCleanGitIsolationAsync(check, json);
        await CheckMetadataRefreshTrustProvidersFlatFileAndEncryptionAsync(check, json);
        await CheckRound1RegressionsAsync(check, json);
    }

    private static void CheckDispatchAndProvidersParity(Action<bool, string> check)
    {
        string[] methods =
        [
            "ssisStudio.loadDataFlow",
            "ssisStudio.saveDataFlow",
            "ssisStudio.refreshMetadata"
        ];
        using var service = new SqlService();
        foreach (var method in methods)
        {
            check(SqlService.MethodNames.Contains(method), $"MethodNames contains {method}");
            check(service.LaneOf(method) == RequestLane.SsisStudio, $"{method} routes to SsisStudio lane");
            check(Providers.Of(method).SequenceEqual([Providers.SqlServer]), $"{method} is SQL-Server-only in Providers.cs");
            check(!SqlService.SensitiveMethods.Contains(method), $"{method} is not in SensitiveMethods");
        }
    }

    private static void CheckSqlTemplatesAndLint(Action<bool, string> check)
    {
        var templates = new[]
        {
            ("Command", SsisMetadataRefreshSql.DescribeFirstResultSet),
            ("DatabaseCommand", SsisMetadataRefreshSql.DescribeDatabaseFirstResultSet),
            ("TwoPartTable", SsisMetadataRefreshSql.DescribeTableFirstResultSet),
            ("ThreePartTable", SsisMetadataRefreshSql.DescribeDatabaseTableFirstResultSet)
        };
        foreach (var (name, sql) in templates)
        {
            var issues = SsisMetadataRefreshSql.Lint(sql);
            check(issues.Count == 0, $"Constant SQL template {name} passes lint (issues: {string.Join("; ", issues)})");
            check(sql.Contains("sp_describe_first_result_set", StringComparison.OrdinalIgnoreCase),
                $"Template {name} uses sp_describe_first_result_set");
        }

        // Negative lint assertions: must catch unsanitized/dynamic/mutating SQL!
        check(SsisMetadataRefreshSql.Lint("SELECT * FROM dbo.Orders").Count > 0, "Lint rejects non-sp_describe_first_result_set query");
        check(SsisMetadataRefreshSql.Lint("EXEC sys.sp_describe_first_result_set @tsql = N'SELECT * FROM ' + @table;").Count > 0,
            "Lint rejects raw @table without QUOTENAME");
        check(SsisMetadataRefreshSql.Lint("DECLARE @q nvarchar(max) = N'SELECT * FROM ' + QUOTENAME(@db) + N'.dbo.T'; EXEC(@q);").Count > 0,
            "Lint rejects dynamic EXEC(@q)");
        check(SsisMetadataRefreshSql.Lint("EXEC sys.sp_describe_first_result_set @tsql = @unknownParam;").Count > 0,
            "Lint rejects undeclared @unknownParam");
        check(SsisMetadataRefreshSql.Lint("DROP TABLE dbo.Users; EXEC sys.sp_describe_first_result_set @tsql = @tsql;").Count > 0,
            "Lint rejects DDL/DML mutations");
    }

    private static void CheckUpstreamDownstreamRenamesAndErrorBranches(Action<bool, string> check)
    {
        var packageXml = BuildRichPipelinePackageXml();
        var pkg = DtsxSerializer.Parse(packageXml);
        var task = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT Load Customers");
        check(task is not null && task.DataFlow is not null, "Parsed rich Data Flow task from DTSX");

        var df = task!.DataFlow!;
        var graph = DataFlowLineageEngine.Analyze(df);
        check(df.Components.Count == 6, $"Expected 6 components in rich pipeline, got {df.Components.Count}");
        check(graph.Paths.Count == 5, $"Expected 5 paths (4 data + 1 error), got {graph.Paths.Count}");
        check(graph.Paths.Count(p => p.IsErrorOutput) == 1, "Exactly 1 Error Output path detected");
        check(DataFlowComponentCatalog.Classify(df.Components.Single(c => c.Name == "OLE DB Source")).Role == DataFlowComponentRole.Source, "OLE DB Source role is Source");
        check(DataFlowComponentCatalog.Classify(df.Components.Single(c => c.Name == "Lookup Region")).Role == DataFlowComponentRole.Transform, "Lookup role is Transform");
        check(DataFlowComponentCatalog.Classify(df.Components.Single(c => c.Name == "Derived Column")).Role == DataFlowComponentRole.Transform, "Derived Column role is Transform");
        check(DataFlowComponentCatalog.Classify(df.Components.Single(c => c.Name == "Data Conversion")).Role == DataFlowComponentRole.Transform, "Data Conversion role is Transform");
        check(DataFlowComponentCatalog.Classify(df.Components.Single(c => c.Name == "OLE DB Destination")).Role == DataFlowComponentRole.Destination, "OLE DB Destination role is Destination");
        check(DataFlowComponentCatalog.Classify(df.Components.Single(c => c.Name == "Error File Destination")).Role == DataFlowComponentRole.Destination, "Error File Destination role is Destination");

        // As the scan of installed components names them, whatever their version.
        foreach (var (classId, kind) in new[] { ("DTSTransform.RowCount.9", "RowCount"), ("DTSTransform.RowCount", "RowCount"), ("DTSTransform.CopyMap.8", "CopyColumn"), ("DTSTransform.Pivot.9", "Other") })
        {
            check(DataFlowComponentCatalog.Classify(new DtsxPipelineComponent { Name = "Rows", ComponentClassId = classId, Inputs = { new DtsxComponentInput() }, Outputs = { new DtsxComponentOutput() } }).Kind == kind, $"{classId} is classified as {kind}");
        }
        check(DataFlowPipelineEditor.CreateDefaultComponent("Rows", "Rows", "Rows", "DTSTransform.CopyMap.9", null).Outputs.All(output => !output.IsErrorOut), "A Copy Column added from the installed components has no error output");

        var srcKey = DataFlowComponentCatalog.ResolveComponentKey(df.Components.Single(c => c.Name == "OLE DB Source"));
        var lkpKey = DataFlowComponentCatalog.ResolveComponentKey(df.Components.Single(c => c.Name == "Lookup Region"));
        var drvKey = DataFlowComponentCatalog.ResolveComponentKey(df.Components.Single(c => c.Name == "Derived Column"));
        var dstKey = DataFlowComponentCatalog.ResolveComponentKey(df.Components.Single(c => c.Name == "OLE DB Destination"));
        var errKey = DataFlowComponentCatalog.ResolveComponentKey(df.Components.Single(c => c.Name == "Error File Destination"));

        // Trace CustomerId (lineageId 10) from Source -> Lookup -> Derived -> Data Conversion -> Destination AND Error branch!
        check(graph.TracesByLineageId.TryGetValue("10", out var custTrace), "Trace exists for CustomerId (lineageId=10)");
        check(custTrace!.OriginComponentName == "OLE DB Source", "CustomerId origin is OLE DB Source");
        check(custTrace.HighlightedComponentIds.Contains(srcKey), "CustomerId trace highlights OLE DB Source");
        check(custTrace.HighlightedComponentIds.Contains(lkpKey), "CustomerId trace highlights Lookup Region");
        check(custTrace.HighlightedComponentIds.Contains(drvKey), "CustomerId trace highlights Derived Column");
        check(custTrace.HighlightedComponentIds.Contains(dstKey), "CustomerId trace highlights OLE DB Destination");
        check(custTrace.HighlightedComponentIds.Contains(errKey), "CustomerId trace highlights Error File Destination");
        check(custTrace.ErrorBranchPathIds.Count == 1, "CustomerId trace flags error branch path");

        // Trace FullName (lineageId 11) -> Derived Column expression -> DisplayName (lineageId 30) -> Data Conversion NarrowName (lineageId 40) with TYPE_NARROWING -> Destination!
        check(graph.TracesByLineageId.TryGetValue("11", out var fullNameTrace), "Trace exists for FullName (lineageId=11)");
        check(fullNameTrace!.HighlightedLineageIds.Contains("30"), "FullName downstream trace links derived DisplayName (lineageId=30)");
        check(fullNameTrace.HighlightedLineageIds.Contains("40"), "FullName downstream trace links converted NarrowName (lineageId=40)");
        check(fullNameTrace.Hops.Any(h => h.HopKind == "rename" && h.ColumnName == "CustomerFullName"), "Rename/alias hop detected on FullName -> CustomerFullName");
        check(fullNameTrace.Hops.Any(h => h.HopKind == "transform" && !string.IsNullOrEmpty(h.Expression)), "Derived Column expression hop recorded");
        check(fullNameTrace.Hops.Any(h => h.HopKind == "typeChange" && h.PreviousDataType is not null && h.DataType != h.PreviousDataType),
            "Data Conversion type/length change hop recorded");

        // Trace backwards from downstream NarrowName (lineageId 40) -> must resolve upstream back to FullName (11) & OLE DB Source!
        check(graph.TracesByLineageId.TryGetValue("40", out var narrowTrace), "Trace exists for NarrowName (lineageId=40)");
        check(narrowTrace!.HighlightedLineageIds.Contains("11") && narrowTrace.HighlightedLineageIds.Contains("30"),
            "Upstream trace from NarrowName walks back through DisplayName (30) to FullName (11)");
        check(narrowTrace.HighlightedComponentIds.Contains(srcKey) && narrowTrace.HighlightedComponentIds.Contains(dstKey),
            "Upstream+downstream trace from NarrowName spans Source to Destination");
        check(narrowTrace.Hops.First().ComponentName == "OLE DB Source" && narrowTrace.Hops.Last().ComponentName == "OLE DB Destination",
            "Hops are ordered topologically from Source to Destination");
        check(narrowTrace.Hops.Any(h => h.ComponentName == "Lookup Region" && h.ColumnName == "FullName"),
            "Upstream pass-through hop on Lookup Region displays carried FullName instead of downstream NarrowName");

        // Type/length narrowing warning (wstr(100) -> wstr(40))
        check(graph.Diagnostics.Any(d => d.Code == "TYPE_NARROWING" && d.LineageId == "40"),
            "TYPE_NARROWING warning emitted when Data Conversion shortens wstr(100) to wstr(40)");

        // Lookup reference column (RegionName, lineageId 20) linked to JoinToReferenceColumn (RegionId, lineageId 12)
        check(graph.TracesByLineageId.TryGetValue("12", out var regionIdTrace), "Trace exists for RegionId (lineageId=12)");
        check(regionIdTrace!.HighlightedLineageIds.Contains("20"), "Lookup links join key RegionId (12) to CopyFromReferenceColumn RegionName (20)");
        check(graph.TracesByLineageId.TryGetValue("20", out var regionNameTrace) && regionNameTrace!.HighlightedLineageIds.Contains("12"),
            "Lookup upstream trace from RegionName (20) reaches join key RegionId (12)");
    }

    private static void CheckUnionAllAggregateSortAndScriptLineage(Action<bool, string> check)
    {
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="MultiTransformPkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Multi" DTS:DTSID="{AAA11111-1111-1111-1111-111111111111}" DTS:refId="Package\DFT Multi">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="101" refId="Package\DFT Multi\Source A" name="Source A" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="1011" refId="Package\DFT Multi\Source A.Outputs[Out]" name="Out">
                              <outputColumns>
                                <outputColumn id="10111" name="Amt" lineageId="1001" dataType="numeric" precision="18" scale="2" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="102" refId="Package\DFT Multi\Union All" name="Union All" componentClassID="Microsoft.UnionAll">
                          <inputs>
                            <input id="1020" refId="Package\DFT Multi\Union All.Inputs[In1]" name="In1">
                              <inputColumns>
                                <inputColumn id="10201" cachedName="Amt" lineageId="1001">
                                  <properties>
                                    <property name="OutputColumnLineageID">#{2001}</property>
                                  </properties>
                                </inputColumn>
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="1021" refId="Package\DFT Multi\Union All.Outputs[Out]" name="Out">
                              <outputColumns>
                                <outputColumn id="10211" name="TotalAmt" lineageId="2001" dataType="numeric" precision="18" scale="2" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="103" refId="Package\DFT Multi\Aggregate" name="Aggregate" componentClassID="Microsoft.Aggregate">
                          <inputs>
                            <input id="1030" refId="Package\DFT Multi\Aggregate.Inputs[In]" name="In">
                              <inputColumns>
                                <inputColumn id="10301" cachedName="TotalAmt" lineageId="2001" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="1031" refId="Package\DFT Multi\Aggregate.Outputs[Out]" name="Out">
                              <outputColumns>
                                <outputColumn id="10311" name="SumAmt" lineageId="3001" dataType="numeric" precision="18" scale="2">
                                  <properties>
                                    <property name="AggregationColumnId">#{2001}</property>
                                  </properties>
                                </outputColumn>
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="104" refId="Package\DFT Multi\Script Transform" name="Script Transform" componentClassID="Microsoft.ManagedComponentHost">
                          <properties>
                            <property name="UserComponentTypeName">Microsoft.SqlServer.Dts.Pipeline.ScriptComponentHost</property>
                          </properties>
                          <inputs>
                            <input id="1040" refId="Package\DFT Multi\Script Transform.Inputs[In]" name="In">
                              <inputColumns>
                                <inputColumn id="10401" cachedName="SumAmt" lineageId="3001" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="1041" refId="Package\DFT Multi\Script Transform.Outputs[Out]" name="Out" synchronousInputId="1040">
                              <outputColumns>
                                <outputColumn id="10411" name="FormattedSum" lineageId="4001" dataType="wstr" length="64" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" name="A to Union" startId="1011" endId="1020" />
                        <path id="p2" name="Union to Agg" startId="1021" endId="1030" />
                        <path id="p3" name="Agg to Script" startId="1031" endId="1040" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var df = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT Multi")!.DataFlow!;
        var graph = DataFlowLineageEngine.Analyze(df);

        var scriptComp = df.Components.Single(c => c.Name == "Script Transform");
        check(DataFlowComponentCatalog.Classify(scriptComp).Kind == "ScriptComponent",
            "ManagedComponentHost with ScriptComponentHost classified as ScriptComponent");
        check(graph.TracesByLineageId.TryGetValue("1001", out var amtTrace), "Trace exists for Amt (1001)");
        check(amtTrace!.HighlightedLineageIds.Contains("2001"), "Union All links input 1001 -> OutputColumnLineageID 2001");
        check(amtTrace.HighlightedLineageIds.Contains("3001"), "Aggregate links input 2001 -> AggregationColumnId 3001");
        check(amtTrace.HighlightedLineageIds.Contains("4001"), "Script Component links input 3001 -> output 4001");
    }

    private static void CheckCycleDetectionAndBrokenDiagnostics(Action<bool, string> check)
    {
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="BrokenPkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Broken" DTS:DTSID="{BBB22222-2222-2222-2222-222222222222}" DTS:refId="Package\DFT Broken">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT Broken\CompA" name="CompA" componentClassID="Microsoft.DerivedColumn">
                          <inputs>
                            <input id="10" name="InA">
                              <inputColumns>
                                <inputColumn id="100" cachedName="GhostCol" lineageId="99999" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="11" name="OutA" synchronousInputId="10">
                              <outputColumns>
                                <outputColumn id="110" name="ColA" lineageId="501" dataType="i4">
                                  <properties>
                                    <property name="SourceInputColumnLineageID">#{88888}</property>
                                  </properties>
                                </outputColumn>
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="2" refId="Package\DFT Broken\CompB" name="CompB" componentClassID="Microsoft.OLEDBDestination">
                          <inputs>
                            <input id="20" name="InB">
                              <inputColumns>
                                <inputColumn id="200" cachedName="ColA" lineageId="501" externalMetadataColumnId="77777" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="21" name="OutB" />
                          </outputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" name="A to B" startId="11" endId="20" />
                        <path id="p2" name="B back to A" startId="21" endId="10" />
                        <path id="p3" name="Dangling Path" startId="11" endId="999999" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var df = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT Broken")!.DataFlow!;
        var graph = DataFlowLineageEngine.Analyze(df);

        check(graph.HasCycles, "Cycle between CompA and CompB detected");
        check(graph.Diagnostics.Any(d => d.Code == "CYCLE_DETECTED"), "CYCLE_DETECTED diagnostic emitted");
        check(graph.Diagnostics.Any(d => d.Code == "BROKEN_LINEAGE_ID" && d.LineageId == "99999"), "BROKEN_LINEAGE_ID diagnostic emitted for GhostCol");
        check(graph.Diagnostics.Any(d => d.Code == "DANGLING_PROPERTY_LINEAGE_ID" && d.LineageId == "501" && d.Message.Contains("88888", StringComparison.Ordinal)), "DANGLING_PROPERTY_LINEAGE_ID diagnostic emitted for #{88888}");
        check(graph.Diagnostics.Any(d => d.Code == "BROKEN_PATH_ENDPOINT" && d.PathId == "p3"), "BROKEN_PATH_ENDPOINT diagnostic emitted for dangling path");
        check(graph.Diagnostics.Any(d => d.Code == "MISSING_EXTERNAL_COLUMN" && d.LineageId == "501"), "MISSING_EXTERNAL_COLUMN diagnostic emitted for missing externalMetadataColumnId");
    }

    /// <summary>tests/fixtures/ssis/column-flow.json: the columns on each card and those each path carries. The canvas's copy of
    /// these rules (src/renderer/src/ssis-studio/canvas/column-flow.ts) reads the same flows in tests/ssis-column-flow.test.ts.</summary>
    private static void CheckSharedColumnFlow(Action<bool, string> check)
    {
        var path = Path.Combine(GoldenText.Repository(), "tests", "fixtures", "ssis", "column-flow.json");
        var flows = System.Text.Json.Nodes.JsonNode.Parse(File.ReadAllText(path))!["flows"]!.AsArray();
        static string RefId(string component, string kind, string name) => $@"Package\Load\{component}.{kind}[{name}]";
        static DtsxPipelineColumn ColumnOf(System.Text.Json.Nodes.JsonNode column) => new()
        {
            Name = (string)column["name"]!,
            LineageId = (string)column["lineageId"]!,
            DataType = (string?)column["dataType"],
            Length = (int?)column["length"],
            Precision = (int?)column["precision"],
            Scale = (int?)column["scale"],
            UsageType = (string?)column["usageType"],
        };
        foreach (var flow in flows)
        {
            var pipeline = new DtsxDataFlowPipeline();
            foreach (var item in flow!["components"]!.AsArray())
            {
                var name = (string)item!["name"]!;
                var component = new DtsxPipelineComponent { Id = $@"Package\Load\{name}", RefId = $@"Package\Load\{name}", Name = name, ComponentClassId = (string)item["classId"]! };
                foreach (var input in item["inputs"]!.AsArray())
                {
                    var refId = RefId(name, "Inputs", (string)input!["name"]!);
                    component.Inputs.Add(new DtsxComponentInput { Id = refId, RefId = refId, Name = (string)input["name"]!, InputColumns = [.. input["columns"]!.AsArray().Select(column => ColumnOf(column!))] });
                }
                foreach (var output in item["outputs"]!.AsArray())
                {
                    var refId = RefId(name, "Outputs", (string)output!["name"]!);
                    component.Outputs.Add(new DtsxComponentOutput
                    {
                        Id = refId,
                        RefId = refId,
                        Name = (string)output["name"]!,
                        IsErrorOut = (bool?)output["error"] ?? false,
                        SynchronousInputId = output["through"] is { } through ? RefId(name, "Inputs", (string)through!) : null,
                        OutputColumns = [.. output["columns"]!.AsArray().Select(column => ColumnOf(column!))],
                    });
                }
                pipeline.Components.Add(component);
            }
            foreach (var (item, index) in flow["paths"]!.AsArray().Select((item, index) => (item!.AsArray(), index)))
                pipeline.Paths.Add(new DtsxPipelinePath { Id = $"p{index}", Name = $"p{index}", StartId = RefId((string)item[0]!, "Outputs", (string)item[1]!), EndId = RefId((string)item[2]!, "Inputs", (string)item[3]!) });

            var graph = DataFlowLineageEngine.Analyze(pipeline);
            var cards = pipeline.Components.ToDictionary(component => component.Name, component => graph.ComponentColumns[component.RefId].Select(column =>
                $"{column.LineageId} | {column.Name} | {column.FormattedType} | {column.OriginComponentName} | {(column.IsErrorColumn ? "error" : "data")}{(column.OriginalName is null ? "" : " | " + column.OriginalName)}").ToArray());
            var actual = JsonSerializer.Serialize(new { cards, carried = graph.Paths.Select(item => item.CarriedLineageIds) });
            var expected = JsonSerializer.Serialize(new { cards = flow["cards"], carried = flow["carried"] });
            check(actual == expected, $"UI-018: DataFlowLineageEngine lists the shared columns for {(string)flow["name"]!}, as column-flow.ts does: {(actual == expected ? "same" : actual)}");
        }
        check(flows.Count >= 2, "UI-018: tests/fixtures/ssis/column-flow.json has its flows");
    }

    private static void CheckPipelineEditorPreservesUnknownXml(Action<bool, string> check)
    {
        var xml = BuildRichPipelinePackageXml();
        var pkg = DtsxSerializer.Parse(xml);
        var task = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT Load Customers")!;
        var df = task.DataFlow!;

        var edits = df.Components.Select(c => new DataFlowComponentEdit(
            Id: c.Id,
            RefId: c.RefId,
            Name: c.Id == "1" ? "OLE DB Source Customers" : c.Name,
            ComponentClassId: c.ComponentClassId,
            Description: c.Description
        )).Append(new DataFlowComponentEdit(
            Id: "Package\\DFT Load Customers\\Row Count",
            RefId: "Package\\DFT Load Customers\\Row Count",
            Name: "Row Count",
            ComponentClassId: "Microsoft.RowCount",
            Description: "Count processed rows"
        )).ToArray();

        var pathEdits = df.Paths.Select(p => new DataFlowPathEdit(p.Id, p.RefId, p.Name, p.StartId, p.EndId)).ToArray();
        DataFlowPipelineEditor.MergePipelineEdits(task, edits, pathEdits);

        var serialized = DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit);
        check(serialized.Contains("CustomOpaqueProp", StringComparison.Ordinal) && serialized.Contains("PreserveMe123", StringComparison.Ordinal),
            "Unknown <property name=\"CustomOpaqueProp\"> preserved verbatim across round-trip");
        check(serialized.Contains("customVendorAttr=\"keep-me\"", StringComparison.Ordinal),
            "Unknown component XML attribute preserved verbatim across round-trip");
        check(serialized.Contains("OLE DB Source Customers", StringComparison.Ordinal), "Renamed component persisted in XML");
        check(serialized.Contains("Microsoft.RowCount", StringComparison.Ordinal), "Added component persisted in XML");
    }

    private static void CheckDestinationLineageIdentity(Action<bool, string> check)
    {
        var flow = DtsxSerializer.Parse(BuildRichPipelinePackageXml()).Executables.Single().DataFlow!;
        var input = flow.Components.Single(c => c.Id == "5").Inputs.Single();
        var mapped = input.InputColumns.Single(c => c.LineageId == "10");
        var prefix = input.RefId + ".ExternalColumns";
        input.ExternalMetadataColumns.Insert(0, new() { RefId = prefix + "[ID]", Name = "ID", DataType = "bool" });
        var target = input.ExternalMetadataColumns.Single(c => c.Id == "5501");
        target.RefId = prefix + "[id]";
        target.Name = "id";
        mapped.ExternalMetadataColumnId = target.RefId;
        var trace = DataFlowLineageEngine.Analyze(flow).TracesByLineageId["10"];
        check(trace.Hops.Any(h => h.ComponentName == "OLE DB Destination" && h.ExternalColumnName == "id"),
            "UI-707: lineage follows the exact destination reference even when ID precedes id");
        mapped.ExternalMetadataColumnId = prefix + "[Id]";
        var graph = DataFlowLineageEngine.Analyze(flow);
        check(graph.Diagnostics.Any(d => d.Code == "MISSING_EXTERNAL_COLUMN" && d.LineageId == "10" && d.Message.Contains("ambiguous", StringComparison.OrdinalIgnoreCase))
            && !graph.TracesByLineageId["10"].Hops.Any(h => h.ComponentName == "OLE DB Destination" && h.ExternalColumnName is not null),
            "UI-707: lineage warns about an ambiguous destination reference without guessing the target");
    }

    private static void CheckDestinationColumnIdentity(Action<bool, string> check)
    {
        var package = DtsxSerializer.Parse(BuildRichPipelinePackageXml());
        var components = package.Executables.Single().DataFlow!.Components;
        var source = components.Single(c => c.Id == "1");
        var output = source.Outputs.First();
        output.OutputColumns[0].Name = "ID"; // lineage 10
        output.OutputColumns[2].Name = "id"; // lineage 12
        var destination = components.Single(c => c.Id == "5");
        var input = destination.Inputs.Single();
        var upper = input.RefId + ".Columns[ID_1]";
        var lower = input.RefId + ".Columns[id]";
        var upperTarget = input.RefId + ".ExternalColumns[ID]";
        var lowerTarget = input.RefId + ".ExternalColumns[id]";
        input.InputColumns.Clear();
        input.InputColumns.Add(new() { RefId = lower, Name = "id", LineageId = "12", ExternalMetadataColumnId = lowerTarget,
            UnknownAttributes = { ["vendor"] = "original" } });
        input.ExternalMetadataColumns.Clear();
        input.ExternalMetadataColumns.Add(new() { RefId = lowerTarget, Name = "id", UnknownAttributes = { ["vendor"] = "lower" } });
        input.ExternalMetadataColumns.Add(new() { RefId = upperTarget, Name = "ID", UnknownAttributes = { ["vendor"] = "upper" } });

        // Add ID before the existing id mapping and reverse the order of the two imported external columns.
        DataFlowComponentEdit[] edits =
        [
            new(source.Id, source.RefId, source.Name, source.ComponentClassId, null),
            new(destination.Id, destination.RefId, destination.Name, destination.ComponentClassId, null,
                InputDetails: [new(input.Id, input.Name, input.RefId,
                    InputColumns: [new("ID", RefId: upper, LineageId: "10", ExternalMetadataColumnId: upperTarget),
                        new("id", RefId: lower, LineageId: "12", ExternalMetadataColumnId: lowerTarget)],
                    ExternalMetadataColumns: [new("ID", RefId: upperTarget), new("id", RefId: lowerTarget)])])
        ];
        for (var pass = 1; pass <= 2; pass++)
        {
            DataFlowPipelineEditor.MergePipelineEdits(package.Executables.Single(), edits, [new("P1", "P1", "Direct", output.RefId, input.RefId)]);
            package = DtsxSerializer.Parse(DtsxSerializer.Write(package, DtsxSaveMode.CleanGit));
            var saved = package.Executables.Single().DataFlow!.Components.Single(c => c.Id == destination.Id).Inputs.Single();
            check(saved.InputColumns.Select(c => (c.RefId, c.LineageId, c.ExternalMetadataColumnId, c.UnknownAttributes.GetValueOrDefault("vendor")))
                .SequenceEqual([(upper, "10", upperTarget, null), (lower, "12", lowerTarget, "original")]),
                $"Save {pass} keeps the existing id column and its opaque metadata when ID is mapped first");
            check(saved.ExternalMetadataColumns.Select(c => (c.RefId, c.UnknownAttributes.GetValueOrDefault("vendor")))
                .SequenceEqual([(upperTarget, "upper"), (lowerTarget, "lower")]),
                $"Save {pass} retains both case-sensitive external column identities and their opaque metadata");
        }
    }

    private static void CheckAdoNetToolboxMetadata(Action<bool, string> check)
    {
        var package = DtsxSerializer.Parse(BuildRichPipelinePackageXml());
        var pipeline = package.Executables.Single().DataFlow!;
        pipeline.Components.Clear();
        pipeline.Paths.Clear();
        const string source = @"Package\DFT Load Customers\ADO NET Source";
        const string destination = @"Package\DFT Load Customers\ADO NET Destination";
        DataFlowComponentEdit[] edits =
        [
            new(source, source, "ADO NET Source", "Microsoft.ManagedComponentHost", null,
                Properties: [new("UserComponentTypeName", "Microsoft.DataReaderSourceAdapter", "System.String"),
                    new("SqlCommand", "SELECT 1", "System.String")]),
            new(destination, destination, "ADO NET Destination", "Microsoft.ManagedComponentHost", null,
                Properties: [new("UserComponentTypeName", "Microsoft.ADONETDestination", "System.String"),
                    new("TableOrViewName", "dbo.Orders", "System.String")])
        ];
        for (var pass = 0; pass < 2; ++pass)
        {
            DataFlowPipelineEditor.MergePipelineEdits(package.Executables.Single(), edits, []);
            package = DtsxSerializer.Parse(DtsxSerializer.Write(package));
            var components = package.Executables.Single().DataFlow!.Components;
            var read = components[0];
            var write = components[1];
            check(DataFlowComponentCatalog.Classify(read).Kind == "AdoNetSource" && read.Version == "4"
                && read.Outputs.Any(o => o.Name == "ADO NET Source Output" && o.ExternalMetadataColumnsIsUsed == true)
                && DataFlowComponentCatalog.GetPropertyValue(read, "AccessMode") == "2"
                && DataFlowComponentCatalog.GetPropertyValue(read, "SqlCommand") == "SELECT 1",
                "The ADO.NET source retains its managed type, ports and query after a save");
            check(DataFlowComponentCatalog.Classify(write).Kind == "AdoNetDestination" && write.Version == "2"
                && write.Inputs.Single().Name == "ADO NET Destination Input"
                && write.Outputs.Single().SynchronousInputId == write.Inputs.Single().RefId
                && DataFlowComponentCatalog.GetPropertyValue(write, "UseBulkInsertWhenPossible") == "true"
                && DataFlowComponentCatalog.GetPropertyValue(write, "TableOrViewName") == "dbo.Orders",
                "The ADO.NET destination retains its managed type, input and table after a save");
            check(components.All(c => c.Connections.Count == 1 && c.Connections[0].RefId == c.RefId + ".Connections[IDbConnection]"
                && c.Outputs.Single(o => o.IsErrorOut).OutputColumns.Select(col => col.UnknownAttributes.GetValueOrDefault("specialFlags"))
                    .SequenceEqual(["1", "2"])),
                "ADO.NET toolbox adapters have a single native connection slot and flagged error columns");
        }
    }

    private static void CheckFlatFileFirstRefresh(Action<bool, string> check)
    {
        const string read = @"Package\DFT Load Customers\Read";
        var package = DtsxSerializer.Parse(BuildRichPipelinePackageXml());
        var task = package.Executables.Single();
        task.DataFlow!.Components.Clear();
        task.DataFlow.Paths.Clear();
        DataFlowPipelineEditor.MergePipelineEdits(task, [new(read, read, "Read", "Microsoft.FlatFileSource", null)], []);
        var blank = DtsxSerializer.Write(package);

        static DtsxPipelineColumn Raw(DtsxPipelineComponent source) =>
            source.Outputs.Single(o => o.IsErrorOut).OutputColumns.Single(c => !c.UnknownAttributes.ContainsKey("specialFlags"));

        DtsxPipelineColumn Refresh(string type, int? page, Action<DtsxPipelineColumn>? customize = null)
        {
            var reopened = DtsxSerializer.Parse(blank);
            var source = reopened.Executables.Single().DataFlow!.Components.Single();
            var before = Raw(source);
            customize?.Invoke(before);
            var identity = (before.Id, before.RefId, before.LineageId);
            DataFlowPipelineEditor.ApplyRefreshedColumns(source, [new("", "Name", type, 80, null, null, page)]);
            var after = Raw(DtsxSerializer.Parse(DtsxSerializer.Write(reopened)).Executables.Single().DataFlow!.Components.Single());
            check((after.Id, after.RefId, after.LineageId) == identity, "Flat File Source refresh keeps the raw line's identity");
            return after;
        }

        check(Refresh("str", 65001) is { DataType: "text", CodePage: 65001 }
            && Refresh("wstr", null) is { DataType: "nText", CodePage: null },
            "A Flat File Source saved before its first refresh takes the raw error line type from the described fields");
        var custom = Refresh("wstr", null, c => c.UnknownAttributes["description"] = "Imported");
        check(custom is { DataType: "text", CodePage: 1252 } && custom.UnknownAttributes["description"] == "Imported"
            && Refresh("str", 65001, c => c.LineageId = "42").CodePage == 1252
            && Refresh("str", 65001, c => c.CodePage = 932).CodePage == 932,
            "First refresh leaves custom raw error lines and their code pages intact");
    }

    private static void CheckToolboxAdapters(Action<bool, string> check)
    {
        var package = DtsxSerializer.Parse(BuildRichPipelinePackageXml());
        var task = package.Executables.Single();
        task.DataFlow!.Components.Clear();
        task.DataFlow.Paths.Clear();
        const string root = @"Package\DFT Load Customers\";
        const string read = root + "Read", split = root + "Route", lookup = root + "Find", aggregate = root + "Total", write = root + "Write";
        const string output = read + ".Outputs[Flat File Source Output]", line = output + ".Columns[Amount]";
        const string branch = split + ".Outputs[Positive]", fallback = split + ".Outputs[Others]";
        const string input = write + ".Inputs[Flat File Destination Input]", external = input + ".ExternalColumns[Amount]";
        const string count = aggregate + ".Outputs[Aggregate Output]";
        DataFlowComponentEdit[] edits =
        [
            new(read, read, "Read", "Microsoft.FlatFileSource", null, OutputDetails: [
                new(output, "Flat File Source Output", false, output, OutputColumns: [new("Amount", LineageId: line, DataType: "i4")]),
                new(read + ".Outputs[Errors]", "Errors", true, OutputColumns: [new("ErrorCode", DataType: "i4"), new("ErrorColumn", DataType: "i4")])]),
            new(split, split, "Route", "Microsoft.ConditionalSplit", null, OutputDetails: [
                new(branch, "Positive", false, branch, Properties: [
                    new("Expression", "#{" + line + "} > 0", "System.String"), new("FriendlyExpression", "[Amount] > 0", "System.String"),
                    new("EvaluationOrder", "0", "System.Int32")]),
                new(fallback, "Others", false, fallback, Properties: [new("IsDefaultOut", "true", "System.Boolean")]),
                new(split + ".Outputs[Conditional Split Error Output]", "Conditional Split Error Output", true,
                    OutputColumns: [new("ErrorCode", DataType: "i4"), new("ErrorColumn", DataType: "i4")])]),
            new(lookup, lookup, "Find", "Microsoft.Lookup", null, Properties: [
                    new("CacheType", "0", "System.Int32"), new("SqlCommand", "SELECT 10 AS Amount", "System.String")],
                InputDetails: [new(lookup + ".Inputs[Lookup Input]", "Lookup Input",
                    InputColumns: [new("Amount", LineageId: line, Properties: [new("JoinToReferenceColumn", "Amount", "System.String")])])]),
            new(aggregate, aggregate, "Total", "Microsoft.Aggregate", null, OutputDetails: [
                new(count, "Aggregate Output", false, count, OutputColumns: [new("RowCount", DataType: "ui8", Properties: [new("AggregationType", "2", "System.UInt32")])])]),
            new(write, write, "Write", "Microsoft.FlatFileDestination", null, InputDetails: [
                new(input, "Flat File Destination Input", input, InputColumns: [new("Amount", LineageId: line, ExternalMetadataColumnId: external)],
                    ExternalMetadataColumns: [new("Amount", RefId: external)])])
        ];
        DataFlowPathEdit[] paths =
        [
            new("P1", "P1", "Read", output, split + ".Inputs[Conditional Split Input]"),
            new("P2", "P2", "Route", branch, input),
            new("P3", "P3", "Other", fallback, lookup + ".Inputs[Lookup Input]"),
            new("P4", "P4", "Matched", lookup + ".Outputs[Lookup Match Output]", aggregate + ".Inputs[Aggregate Input]")
        ];
        DataFlowPipelineEditor.MergePipelineEdits(task, edits, paths);
        var xml = DtsxSerializer.Write(package);
        var components = XDocument.Parse(xml).Descendants("component").ToDictionary(c => (string)c.Attribute("name")!);
        static XElement Prop(XElement parent, string name) => parent.Element("properties")!.Elements("property").Single(p => (string?)p.Attribute("name") == name);
        var source = components["Read"];
        var amount = source.Descendants("outputColumn").Single(c => (string?)c.Attribute("name") == "Amount");
        var error = source.Descendants("output").Single(o => (string?)o.Attribute("isErrorOut") == "true");
        check((string?)source.Attribute("version") == "1" && amount.Attribute("externalMetadataColumnId") is not null
            && Prop(amount, "FastParse").Value == "false" && Prop(amount, "UseBinaryFormat").Value == "false"
            && error.Descendants("outputColumn").Select(c => (string?)c.Attribute("specialFlags")).SequenceEqual([null, "1", "2"]),
            "Flat File Source binds its external column and reports a single raw error line with native error flags");
        var route = components["Route"];
        var positive = route.Descendants("output").Single(o => (string?)o.Attribute("name") == "Positive");
        check((string?)positive.Attribute("errorOrTruncationOperation") == "Computation"
            && (string?)Prop(positive, "Expression").Attribute("containsID") == "true"
            && (string?)route.Descendants("inputColumn").Single().Attribute("cachedDataType") == "i4",
            "Conditional Split carries the input used in the expression and the native branch dispositions");
        var find = components["Find"];
        var reference = XElement.Parse(Prop(find, "ReferenceMetadataXml").Value).Descendants("referenceColumn").Single();
        check((string?)reference.Attribute("name") == "Amount" && (string?)reference.Attribute("dataType") == "DT_I4"
            && (string?)reference.Attribute("length") == "0" && (string?)reference.Attribute("codePage") == "0",
            "A Lookup has offline reference metadata for the mapped join column");
        check((string?)find.Attribute("version") == "6" && Prop(find, "SqlCommand").Value == "SELECT 10 AS Amount"
            && (string?)find.Descendants("output").Single(o => (string?)o.Attribute("name") == "Lookup Match Output").Attribute("errorRowDisposition") == "FailComponent"
            && (string?)find.Descendants("inputColumn").Single().Attribute("cachedName") == "Amount"
            && Prop(find, "MaxMemoryUsage64").Value == "25" && (string?)Prop(find, "ParameterMap").Attribute("containsID") == "true"
            && find.Descendants("output").All(o => (string?)o.Attribute("exclusionGroup") == "1"),
            "Lookup keeps the configured query and adds native properties, input metadata and the match disposition");
        var total = components["Total"];
        var rowCount = total.Descendants("outputColumn").Single();
        check((string?)total.Attribute("version") == "3" && Prop(total, "AutoExtendFactor").Value == "25"
            && Prop(rowCount, "AggregationType").Value == "2" && Prop(rowCount, "IsBig").Value == "1",
            "Aggregate writes a native count of all rows");
        var destination = components["Write"];
        check((string?)destination.Attribute("version") == "1" && !destination.Descendants("output").Any()
            && (string?)source.Attribute("localeId") == "1033" && (string?)destination.Attribute("localeId") == "1033"
            && (string?)destination.Descendants("inputColumn").Single().Attribute("cachedName") == "Amount"
            && (string?)destination.Descendants("externalMetadataColumn").Single().Attribute("dataType") == "i4"
            && Prop(destination, "EscapeQualifier").Value == "false", "Flat File Destination keeps just its input and typed external metadata");
        var reopened = DtsxSerializer.Parse(xml).Executables.Single();
        reopened.DataFlow!.Components.Single(c => c.Name == "Write").UnknownAttributes.Remove("localeId");
        DataFlowPipelineEditor.MergePipelineEdits(reopened, edits, paths, packageLocaleId: 1031);
        check(reopened.DataFlow.Components.Single(c => c.Name == "Write").UnknownAttributes["localeId"] == "1031"
            && reopened.DataFlow.Components.Single(c => c.Name == "Read").UnknownAttributes["localeId"] == "1033",
            "Missing flat file locales use the package locale without replacing a configured locale");
        check(reopened.DataFlow!.Components.Single(c => c.Name == "Read").Outputs.Single(o => o.IsErrorOut).OutputColumns.Count == 3,
            "Saving again does not duplicate the raw error column");
        check(!DataFlowLineageEngine.Analyze(reopened.DataFlow).Diagnostics.Any(d => d.Code == "DANGLING_PROPERTY_LINEAGE_ID" && d.ComponentId == aggregate)
            && !DataFlowSchemaPropagator.Plan(reopened.DataFlow).Changes.Any(c => c.ComponentId == aggregate && c.ChangeKind == SchemaPropagationChangeKinds.BreakingRemovedColumn),
            "Count All has no upstream column and its native placeholder is not a broken relationship");
        var legacy = reopened.DataFlow.Components.Single(c => c.Name == "Find");
        const string original = "<referenceMetadata><referenceColumns><referenceColumn name='Native'/></referenceColumns></referenceMetadata>";
        legacy.Properties.Single(p => p.Name == "ReferenceMetadataXml").Value = original;
        legacy.Properties.RemoveAll(p => p.Name == "NoMatchBehavior");
        reopened.DataFlow.Paths.Single(p => p.Name == "Matched").StartId = lookup + ".Outputs[Lookup No Match Output]";
        DataFlowNativeMetadata.Complete(reopened.DataFlow);
        check(DataFlowComponentCatalog.GetPropertyValue(legacy, "NoMatchBehavior") == "1",
            "A wired legacy No Match output keeps redirecting when native defaults are added");
        check(DataFlowComponentCatalog.GetPropertyValue(legacy, "ReferenceMetadataXml") == original,
            "Lookups keep their existing native reference metadata");
        legacy.Properties.RemoveAll(p => p.Name == "NoMatchBehavior");
        legacy.Outputs.Single(o => o.Name == "Lookup No Match Output").Id = "201";
        reopened.DataFlow.Paths.Single(p => p.Name == "Matched").StartId = "201";
        DataFlowNativeMetadata.Complete(reopened.DataFlow);
        check(DataFlowComponentCatalog.GetPropertyValue(legacy, "NoMatchBehavior") == "1",
            "A No Match path wired by id still redirects when its output also has a refId");
        legacy.Properties.Single(p => p.Name == "NoMatchBehavior").Value = "0";
        var match = legacy.Outputs.Single(o => o.Name == "Lookup Match Output");
        match.UnknownAttributes["errorRowDisposition"] = "IgnoreFailure";
        DataFlowNativeMetadata.Complete(reopened.DataFlow);
        check(DataFlowComponentCatalog.GetPropertyValue(legacy, "NoMatchBehavior") == "0"
            && match.UnknownAttributes["errorRowDisposition"] == "IgnoreFailure",
            "Explicit Lookup behavior and the saved match disposition win over a wired No Match path");

        var generated = Prop(find, "ReferenceMetadataXml").Value;
        string SaveLookup(string saved, string incoming, string key, bool addCopy = false)
        {
            var copy = DtsxSerializer.Parse(xml);
            var flow = copy.Executables.Single();
            var property = flow.DataFlow!.Components.Single(c => c.Name == "Find").Properties.Single(p => p.Name == "ReferenceMetadataXml");
            property.Value = saved;
            var mappings = new List<DataFlowPropertyEdit> { new("JoinToReferenceColumn", key, "System.String") };
            if (addCopy) mappings.Add(new("CopyFromReferenceColumn", "Total", "System.String"));
            var sql = $"SELECT 10 AS [{key}]" + (addCopy ? ", 20 AS Total" : "");
            var changed = edits.Select(e => e.Id != lookup ? e : e with
            {
                Properties = [new("ReferenceMetadataXml", incoming, "System.String"), new("SqlCommand", sql, "System.String")],
                InputDetails = [new(lookup + ".Inputs[Lookup Input]", "Lookup Input",
                    InputColumns: [new("Amount", LineageId: line, UsageType: addCopy ? "readWrite" : "readOnly", Properties: mappings)])]
            }).ToArray();
            DataFlowPipelineEditor.MergePipelineEdits(flow, changed, paths);
            var serialized = DtsxSerializer.Write(copy);
            var savedLookup = XDocument.Parse(serialized).Descendants("component").Single(c => (string?)c.Attribute("name") == "Find");
            if (addCopy)
            {
                check((string?)Prop(savedLookup.Descendants("inputColumn").Single(), "CopyFromReferenceColumn").Attribute("dataType") == "System.String",
                    "Mapping an empty Lookup copy slot replaces its System.Null type");
                var cleared = DtsxSerializer.Parse(serialized);
                var clearCopy = edits.Select(e => e.Id != lookup ? e : e with
                {
                    InputDetails = [new(lookup + ".Inputs[Lookup Input]", "Lookup Input",
                        InputColumns: [new("Amount", LineageId: line, UsageType: "readOnly", Properties: [
                            new("JoinToReferenceColumn", key, "System.String"), new("CopyFromReferenceColumn", "", "System.Null")])])]
                }).ToArray();
                DataFlowPipelineEditor.MergePipelineEdits(cleared.Executables.Single(), clearCopy, paths);
                var after = XDocument.Parse(DtsxSerializer.Write(cleared)).Descendants("component").Single(c => (string?)c.Attribute("name") == "Find");
                check((string?)Prop(after.Descendants("inputColumn").Single(), "CopyFromReferenceColumn").Attribute("dataType") == "System.Null"
                    && Prop(after, "ReferenceMetadataXml").Value == generated,
                    "Removing the copy after reopening keeps only the join in the generated schema");
            }
            return Prop(savedLookup, "ReferenceMetadataXml").Value;
        }
        var remapped = SaveLookup(generated, generated, "Amount2");
        var changedColumn = XElement.Parse(remapped).Descendants("referenceColumn").Single();
        check((string?)changedColumn.Attribute("name") == "Amount2" && (string?)changedColumn.Attribute("dataType") == "DT_I4"
            && SaveLookup(generated, generated, "Amount") == generated,
            "Saving a new join rebuilds generated Lookup metadata and leaves an unchanged join alone");
        var copied = XElement.Parse(SaveLookup(generated, generated, "Amount", addCopy: true));
        check(copied.Descendants("referenceColumn").Select(c => (string?)c.Attribute("name")).SequenceEqual(["Amount", "Total"]),
            "A mapped copy appears beside its join key in the generated Lookup schema");
        check(SaveLookup(original, original, "Amount2") == original && SaveLookup(generated, original, "Amount2") == original
            && SaveLookup(remapped, remapped, "Amount3") == remapped,
            "Saved native, explicitly replaced and mismatched Lookup metadata are preserved");
        var nested = legacy.Properties.Single(p => p.Name == "ReferenceMetadataXml");
        nested.Value = null;
        nested.RawElement = new XElement("property", XElement.Parse(original));
        DataFlowNativeMetadata.Complete(reopened.DataFlow);
        check(nested.Value is null && nested.RawElement.Descendants("referenceColumn").Single().Attribute("name")?.Value == "Native",
            "An imported XML property with a nested payload is not an empty Lookup schema");
        var operation = reopened.DataFlow.Components.Single(c => c.Name == "Total").Outputs.Single().OutputColumns.Single()
            .UnknownElements.Elements("property").Single(p => (string?)p.Attribute("name") == "AggregationType");
        operation.Value = "4";
        check(DataFlowLineageEngine.Analyze(reopened.DataFlow).Diagnostics.Any(d => d.Code == "DANGLING_PROPERTY_LINEAGE_ID" && d.ComponentId == aggregate)
            && DataFlowSchemaPropagator.Plan(reopened.DataFlow).Changes.Any(c => c.ComponentId == aggregate && c.ChangeKind == SchemaPropagationChangeKinds.BreakingRemovedColumn),
            "A Sum still needs a real input column");
    }

    private static void CheckNativeDataFlowMetadata(Action<bool, string> check)
    {
        // The editable fields sent by the toolbox and editors, without any native component defaults.
        var package = DtsxSerializer.Parse(BuildRichPipelinePackageXml());
        var task = package.Executables.Single();
        task.DataFlow!.Components.Clear();
        task.DataFlow.Paths.Clear();
        const string source = @"Package\DFT Load Customers\Read";
        const string derived = @"Package\DFT Load Customers\Compute";
        const string destination = @"Package\DFT Load Customers\Write";
        const string output = source + ".Outputs[OLE DB Source Output]";
        const string amount = output + ".Columns[Amount]";
        const string computed = derived + ".Outputs[Derived Column Output]";
        const string input = destination + ".Inputs[OLE DB Destination Input]";
        const string external = input + ".ExternalColumns[Total]";
        const string manager = "Package.ConnectionManagers[SalesDB]";
        const string projectId = "{22222222-2222-2222-2222-222222222222}:external";
        DataFlowComponentEdit[] edits =
        [
            new(source, source, "Read", "Microsoft.OLEDBSource", null,
                Properties: [new("AccessMode", "2", "System.Int32"), new("SqlCommand", "SELECT 1 AS Amount", "System.String")],
                Connections: [new("OleDbConnection", ConnectionManagerId: "{11111111-2222-3333-4444-555555555555}", ConnectionManagerRefId: manager)],
                OutputDetails: [
                    new(output, "OLE DB Source Output", false, output, OutputColumns: [
                        new("Amount", LineageId: amount, DataType: "i4"),
                        new("Other", DataType: "wstr", Length: 20)]),
                    new(source + ".Outputs[OLE DB Source Error Output]", "OLE DB Source Error Output", true,
                        OutputColumns: [new("ErrorCode", DataType: "i4"), new("ErrorColumn", DataType: "i4")])]),
            new(derived, derived, "Compute", "Microsoft.DerivedColumn", null,
                OutputDetails: [new(computed, "Derived Column Output", false, computed, OutputColumns: [
                    new("Doubled", DataType: "i4", Properties: [new("Expression", "[Amount] * 2", "System.String")]),
                    new("Copy", DataType: "i4", Properties: [new("Expression", "#{" + amount + "}", "System.String")]),
                    new("Literal", DataType: "wstr", Length: 10, Properties: [new("Expression", "\"[Other]\"", "System.String")])]),
                    new(derived + ".Outputs[Derived Column Error Output]", "Derived Column Error Output", true)]),
            new(destination, destination, "Write", "Microsoft.OLEDBDestination", null,
                Connections: [new("OleDbConnection", ConnectionManagerId: projectId, ConnectionManagerRefId: "Project.ConnectionManagers[DW]")],
                InputDetails: [new(input, "OLE DB Destination Input", input,
                    InputColumns: [new("Doubled", LineageId: computed + ".Columns[Doubled]", ExternalMetadataColumnId: external)],
                    ExternalMetadataColumns: [new("Total", RefId: external)])])
        ];
        DataFlowPathEdit[] paths =
        [
            new("P1", "P1", "First", output, derived + ".Inputs[Derived Column Input]"),
            new("P2", "P2", "Second", computed, input)
        ];
        DataFlowPipelineEditor.MergePipelineEdits(task, edits, paths);
        var saved = DtsxSerializer.Write(package, DtsxSaveMode.CleanGit);
        var components = XDocument.Parse(saved).Descendants("component").ToArray();
        var read = components[0];
        var compute = components[1];
        var write = components[2];
        check((string?)read.Descendants("connection").Single().Attribute("connectionManagerID") == manager
            && (string?)write.Descendants("connection").Single().Attribute("connectionManagerID") == projectId,
            "Data Flow save repairs a stale package GUID and preserves external project IDs");
        check(components.All(c => (bool?)c.Attribute("usesDispositions") == true)
            && (string?)read.Attribute("version") == "7" && (string?)write.Attribute("version") == "4"
            && read.Descendants("property").Any(p => (string?)p.Attribute("name") == "ParameterMapping")
            && compute.Descendants("output").All(o => (int?)o.Attribute("exclusionGroup") == 1),
            "SSIS adapter versions, required properties, dispositions and synchronized exclusion groups are present");
        var first = read.Descendants("outputColumn").First();
        var metadata = read.Descendants("externalMetadataColumn").First();
        check((string?)first.Attribute("externalMetadataColumnId") == (string?)metadata.Attribute("refId")
            && (string?)metadata.Attribute("dataType") == "i4" && (string?)first.Attribute("errorRowDisposition") == "FailComponent",
            "Source columns link to typed external metadata and specify a row disposition");
        var errors = read.Descendants("output").Single(o => (bool?)o.Attribute("isErrorOut") == true).Descendants("outputColumn").ToArray();
        check(errors.Select(c => (string?)c.Attribute("name")).SequenceEqual(["Amount", "Other", "ErrorCode", "ErrorColumn"])
            && (string?)errors[0].Attribute("lineageId") != amount && (int?)errors[1].Attribute("length") == 20
            && (int?)errors[2].Attribute("specialFlags") == 1 && (int?)errors[3].Attribute("specialFlags") == 2,
            "Source error output has independent copies of data columns plus the two native error flags");
        var reference = compute.Descendants("inputColumn").Single();
        check((string?)reference.Attribute("lineageId") == amount && (string?)reference.Attribute("cachedDataType") == "i4"
            && compute.Descendants("property").Any(p => (bool?)p.Attribute("containsID") == true),
            "Derived Column uses just the referenced incoming columns and recognizes native lineage expressions");
        check((string?)write.Descendants("inputColumn").Single().Attribute("cachedDataType") == "i4"
            && (string?)write.Descendants("externalMetadataColumn").Single().Attribute("dataType") == "i4",
            "Manually mapped destination columns inherit the upstream type on both sides of the mapping");

        var sink = task.DataFlow.Components[2];
        // MergePipelineEdits already made the standard destination error port.
        var errorPort = sink.Outputs.Single(o => o.IsErrorOut);
        DataFlowPipelineEditor.ApplyRefreshedColumns(sink, [
            new("", "total", "i4", null, null, null, null), new("", "Total", "numeric", null, 14, 2, null)]);
        var sinkInput = sink.Inputs.Single();
        check(sink.Outputs.Count == 1 && sink.Outputs[0] == errorPort
            && sinkInput.InputColumns.Single().ExternalMetadataColumnId == external
            && sinkInput.ExternalMetadataColumns[0].RefId != external
            && sinkInput.ExternalMetadataColumns[1].RefId == external
            && sinkInput.ExternalMetadataColumns[1].Precision == 14 && sinkInput.ExternalMetadataColumns[1].Scale == 2,
            "UI-697: a case variant cannot steal the native destination mapping and refresh preserves the error port");

        var reopened = DtsxSerializer.Parse(saved).Executables.Single();
        DataFlowPipelineEditor.MergePipelineEdits(reopened, edits, paths);
        var adapter = reopened.DataFlow!.Components[0];
        var error = adapter.Outputs.Single(o => o.IsErrorOut);
        var previous = error.OutputColumns.Single(c => c.Name == "Amount");
        check(previous.LineageId == (string?)errors[0].Attribute("lineageId") && error.OutputColumns.Count == 4,
            "Saving the same edits again does not duplicate error metadata or change error lineage");
        DataFlowPipelineEditor.ApplyRefreshedColumns(adapter, [
            new("", "Amount", "i8", null, null, null, null),
            new("", "ErrorCode", "str", 8, null, null, 1252)]);
        check(error.OutputColumns.Contains(previous) && previous.DataType == "i8" && error.OutputColumns.Count == 4
            && error.OutputColumns.Select(c => c.RefId).Distinct().Count() == 4
            && error.OutputColumns.Single(c => c.Name == "ErrorCode").CodePage == 1252,
            "Refresh updates the error row, even when a query returns a column named ErrorCode");
        var original = adapter.Outputs.Single(o => !o.IsErrorOut).OutputColumns.Single(c => c.Name == "Amount");
        var originalExternal = original.ExternalMetadataColumnId;
        DataFlowPipelineEditor.ApplyRefreshedColumns(adapter, [
            new("", "amount", "i4", null, null, null, null), new("", "Amount", "i8", null, null, null, null)]);
        check(original.Name == "Amount" && original.LineageId == amount && original.ExternalMetadataColumnId == originalExternal
            && previous.Name == "Amount" && error.OutputColumns.Single(c => c.Name == "Amount") == previous,
            "A new lowercase alias appearing first cannot take the original column or error lineage on refresh");

        // A join can deliver the same display name twice under distinct lineages. Keep both
        // references when the expression uses both, including on the next metadata refresh.
        const string otherAmount = output + ".Columns[SecondAmount]";
        var outputs = edits[0].OutputDetails!.ToArray();
        outputs[0] = outputs[0] with { OutputColumns = [
            new("Amount", RefId: amount, LineageId: amount, DataType: "i4"),
            new("amount", RefId: otherAmount, LineageId: otherAmount, DataType: "i8")] };
        edits[0] = edits[0] with { OutputDetails = outputs };
        var computedOutputs = edits[1].OutputDetails!.ToArray();
        computedOutputs[0] = computedOutputs[0] with { OutputColumns = [
            new("Doubled", DataType: "i4", Properties: [new("Expression", "#{" + amount + "} + #{" + otherAmount + "}", "System.String")])] };
        edits[1] = edits[1] with { OutputDetails = computedOutputs };
        DataFlowPipelineEditor.MergePipelineEdits(reopened, edits, paths);
        var inputs = reopened.DataFlow.Components[1].Inputs.Single().InputColumns;
        check(inputs.Select(c => c.LineageId).ToHashSet().SetEquals([amount, otherAmount])
            && inputs.Select(c => c.RefId).Distinct(StringComparer.OrdinalIgnoreCase).Count() == 2,
            "Derived Column assigns distinct references to identically named incoming columns");
        DataFlowPipelineEditor.ApplyRefreshedColumns(adapter, [
            new("", "Amount", "i4", null, null, null, null), new("", "amount", "i8", null, null, null, null),
            new("", "Added", "i4", null, null, null, null)]);
        var primary = adapter.Outputs.Single(o => !o.IsErrorOut);
        check(primary.OutputColumns.Select(c => c.LineageId).Distinct(StringComparer.OrdinalIgnoreCase).Count() == 3
            && primary.ExternalMetadataColumns.Select(c => c.RefId).Distinct(StringComparer.OrdinalIgnoreCase).Count() == 3
            && error.OutputColumns.Select(c => c.RefId).Distinct(StringComparer.OrdinalIgnoreCase).Count() == 5
            && error.OutputColumns.Single(c => c.Name == "Amount").DataType == "i4"
            && error.OutputColumns.Single(c => c.Name == "amount").DataType == "i8",
            "Refresh matches each case-variant column once on the primary and error outputs");
    }

    private static async Task CheckLoadSaveAndCleanGitIsolationAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-df-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var dtsxPath = Path.Combine(tempDir, "Customers.dtsx");
            await File.WriteAllTextAsync(dtsxPath, BuildRichPipelinePackageXml());

            // Seed a sidecar with pre-existing controlFlow, eventHandlers, and scripts sections!
            var seeded = new VariaLayoutSidecar
            {
                PackageName = "Customers",
                SeededFromDesignTime = false
            };
            seeded.ControlFlow.Nodes["Package\\DFT Load Customers"] = new VariaNodeGeometry(120, 80, 228, 64);
            var ehLayout = new VariaCanvasLayout();
            ehLayout.Nodes["EHNode"] = new VariaNodeGeometry(40, 40, 200, 60);
            seeded.EventHandlers["Package.EventHandlers[OnError]"] = ehLayout;
            seeded.Scripts["Script1"] = new VariaScriptBinding(
                Kind: "scriptTask",
                TargetId: "Script1",
                ProjectName: "VstaProj1",
                SourcePath: "scripts/Customers/Script1/");
            VariaLayoutSerializer.SaveFile(tempDir, dtsxPath, seeded);

            var originalBytes = await File.ReadAllBytesAsync(dtsxPath);

            using var dispatcher = new SsisStudioDispatcher();
            var loaded = (SsisStudioLoadDataFlowResult)await dispatcher.DispatchAsync(
                "ssisStudio.loadDataFlow",
                JsonSerializer.SerializeToElement(new SsisStudioLoadDataFlowArgs(
                    RootPath: tempDir,
                    PackagePath: dtsxPath,
                    TaskId: "Package\\DFT Load Customers"), json),
                json,
                CancellationToken.None);

            check(loaded.Components.Count == 6, "ssisStudio.loadDataFlow returns 6 components");
            check(loaded.TracesByLineageId.ContainsKey("10") && loaded.TracesByLineageId.ContainsKey("40"),
                "ssisStudio.loadDataFlow includes full column lineage traces");

            // Layout-only save via savePackageLayout: MUST leave .dtsx byte-identical AND preserve controlFlow / eventHandlers / scripts in .varia.json!
            var updatedSidecar = loaded.Layout with
            {
                DataFlows = new Dictionary<string, SsisStudioCanvasLayoutDto>(loaded.Layout.DataFlows)
                {
                    ["Package\\DFT Load Customers"] = new SsisStudioCanvasLayoutDto(
                        Nodes: new Dictionary<string, SsisStudioNodeGeometryDto>
                        {
                            ["Package\\DFT Load Customers\\OLE DB Source"] = new(40, 100, 246, 120)
                        },
                        Annotations: [],
                        Viewport: new SsisStudioViewportDto(12, 24, 1.1))
                }
            };
            await dispatcher.DispatchAsync(
                "ssisStudio.savePackageLayout",
                JsonSerializer.SerializeToElement(new SsisStudioSavePackageLayoutArgs(
                    RootPath: tempDir,
                    PackagePath: dtsxPath,
                    Layout: updatedSidecar), json),
                json,
                CancellationToken.None);

            var afterLayoutBytes = await File.ReadAllBytesAsync(dtsxPath);
            check(originalBytes.SequenceEqual(afterLayoutBytes), "Clean Git: savePackageLayout for dataFlows leaves .dtsx byte-identical");

            var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(tempDir, dtsxPath);
            var savedSidecar = VariaLayoutSerializer.ParseJson(await File.ReadAllTextAsync(sidecarPath));
            check(savedSidecar.ControlFlow.Nodes.ContainsKey("Package\\DFT Load Customers"), "Sidecar preserves controlFlow section");
            check(savedSidecar.EventHandlers.ContainsKey("Package.EventHandlers[OnError]"), "Sidecar preserves eventHandlers section");
            check(savedSidecar.Scripts.ContainsKey("Script1"), "Sidecar preserves scripts section");
            check(savedSidecar.DataFlows.TryGetValue("Package\\DFT Load Customers", out var dfLayout)
                && dfLayout.Nodes.TryGetValue("Package\\DFT Load Customers\\OLE DB Source", out var geom)
                && geom.X == 40 && geom.Y == 100 && dfLayout.Viewport?.Zoom == 1.1,
                "Sidecar persists Data Flow component coordinates & viewport under dataFlows section");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckLookupDispositionAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var root = Directory.CreateTempSubdirectory("varia-lookup-");
        try
        {
            // Native Lookup v6 stores the operation on the match output, independently
            // of the Copy Column operation and the NoMatchBehavior component property.
            const string xml = """
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="Load" DTS:ProtectionLevel="0">
                  <DTS:Executables><DTS:Executable DTS:ObjectName="Flow" DTS:refId="Package\Flow" DTS:ExecutableType="Microsoft.Pipeline">
                    <DTS:ObjectData><pipeline><components>
                      <component name="Region" refId="Package\Flow\Region" componentClassID="Microsoft.Lookup" version="6" usesDispositions="true">
                        <properties><property name="NoMatchBehavior" dataType="System.Int32">0</property></properties>
                        <inputs><input refId="Package\Flow\Region.Inputs[Lookup Input]" name="Lookup Input" /></inputs>
                        <outputs>
                          <output refId="Package\Flow\Region.Outputs[Lookup No Match Output]" name="Lookup No Match Output" />
                          <output refId="Package\Flow\Region.Outputs[Lookup Match Output]" name="Lookup Match Output"
                                  errorOrTruncationOperation="Lookup" errorRowDisposition="IgnoreFailure">
                            <outputColumns><outputColumn name="Region" refId="Package\Flow\Region.Outputs[Lookup Match Output].Columns[Region]"
                              lineageId="42" dataType="i4" errorOrTruncationOperation="Copy Column" truncationRowDisposition="FailComponent" /></outputColumns>
                          </output>
                          <output refId="Package\Flow\Region.Outputs[Lookup Error Output]" name="Lookup Error Output" isErrorOut="true" />
                        </outputs>
                      </component>
                    </components></pipeline></DTS:ObjectData>
                  </DTS:Executable></DTS:Executables>
                </DTS:Executable>
                """;
            var file = Path.Combine(root.FullName, "Load.dtsx");
            File.WriteAllText(file, xml);
            using var dispatcher = new SsisStudioDispatcher();
            const string task = @"Package\Flow";
            var loaded = (SsisStudioLoadDataFlowResult)await dispatcher.DispatchAsync("ssisStudio.loadDataFlow",
                JsonSerializer.SerializeToElement(new SsisStudioLoadDataFlowArgs(root.FullName, file, task), json), json, CancellationToken.None);
            var lookup = loaded.Components.Single();
            check(lookup.OutputDetails![1].ErrorRowDisposition == "IgnoreFailure" && lookup.InputDetails!.Single().ErrorRowDisposition is null,
                "Load exposes the native Lookup match disposition without adding an input disposition");

            async Task Save(string? disposition, bool redirect = false)
            {
                var edit = new SsisStudioDataFlowComponentEditDto(lookup.Id, lookup.Name, lookup.ComponentClassId, lookup.RefId,
                    Properties: [new SsisStudioDataFlowPropertyDto("NoMatchBehavior", redirect ? "1" : "0", "System.Int32")],
                    InputDetails: lookup.InputDetails,
                    OutputDetails: lookup.OutputDetails!.Select(o => o.Name == "Lookup Match Output"
                        ? o with { ErrorRowDisposition = disposition } : o).ToList());
                var saved = (SsisStudioSaveDataFlowResult)await dispatcher.DispatchAsync("ssisStudio.saveDataFlow",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveDataFlowArgs(root.FullName, file, task, [edit], []), json),
                    json, CancellationToken.None);
                var component = SsisXml.LoadFile(root.FullName, file).Descendants("component").Single();
                var match = component.Descendants("output").ElementAt(1);
                check(saved.DataFlow.Components.Single().OutputDetails![1].ErrorRowDisposition == disposition
                    && (string?)match.Attribute("errorRowDisposition") == disposition
                    && (string?)match.Attribute("errorOrTruncationOperation") == (redirect ? null : "Lookup")
                    && component.Descendants().Attributes("errorRowDisposition").All(a => a.Parent == match)
                    && (string?)match.Descendants("outputColumn").Single().Attribute("truncationRowDisposition") == "FailComponent",
                    $"Lookup save persists {disposition ?? "No Match Output"} only on the match output and preserves column settings");
            }

            await Save("IgnoreFailure");
            await Save("RedirectRow");
            await Save(null, redirect: true);
            await Save("FailComponent");
            // Older saves left the invalid input attribute on disk. Omitting it from the
            // edit must remove it during merge without overriding the native output.
            File.WriteAllText(file, xml.Replace("name=\"Lookup Input\"", "name=\"Lookup Input\" errorRowDisposition=\"FailComponent\"", StringComparison.Ordinal));
            await Save("IgnoreFailure");
        }
        finally { root.Delete(recursive: true); }
    }

    private static async Task CheckMetadataRefreshTrustProvidersFlatFileAndEncryptionAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-refresh-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var dtsxPath = Path.Combine(tempDir, "RefreshPkg.dtsx");
            await File.WriteAllTextAsync(dtsxPath, BuildRichPipelinePackageXml());

            var csvPath = Path.Combine(tempDir, "customers.csv");
            await File.WriteAllTextAsync(csvPath,
                "CustomerId,FullName,SignupDate,Balance,IsActive\n" +
                "101,Ada Lovelace,2026-01-15,1234.50,true\n" +
                "102,Grace Hopper,2026-02-20,9876.25,false\n");

            using var dispatcher = new SsisStudioDispatcher();

            // A SQL Workbench describe of a saved OLE DB destination must update the input only.
            var sinkPath = Path.Combine(tempDir, "Sink.dtsx");
            await File.WriteAllTextAsync(sinkPath, BuildRichPipelinePackageXml());
            var warehouse = new List<DescribedSqlColumn>
            {
                new("CustomerName", "nvarchar", 200, 0, 0, false),
                new("CustomerKey", "bigint", 8, 19, 0, false),
                new("Region", "nvarchar", 120, 0, 0, false),
                new("NewColumn", "int", 4, 10, 0, true)
            };
            var refresh = new SsisMetadataRefreshService(new SsisStudioWorkspaceState(),
                liveConnectionDescriber: (_, _, _, _, _, _, _) => Task.FromResult(warehouse));
            var sinkArgs = new SsisStudioRefreshMetadataArgs(tempDir, sinkPath, @"Package\DFT Load Customers",
                Trusted: true, ComponentId: "5", ConnectionId: "workbench", TableName: "dbo.Customers", PersistToDisk: true);
            var updated = await refresh.RefreshMetadataAsync(sinkArgs, CancellationToken.None);
            var savedSink = await File.ReadAllTextAsync(sinkPath);
            var destination = DtsxSerializer.Parse(savedSink).Executables.Single().DataFlow!.Components.Single(c => c.Id == "5");
            var input = destination.Inputs.Single();
            check(updated.Ok && updated.UpdatedColumnCount == 4 && destination.Outputs.Count == 0
                && input.InputColumns.Select(c => c.ExternalMetadataColumnId).SequenceEqual(["5501", "5502", "5503"])
                && input.ExternalMetadataColumns.Select(c => c.Name).SequenceEqual(warehouse.Select(c => c.Name))
                && input.ExternalMetadataColumns[0].Id == "5502" && input.ExternalMetadataColumns[0].Length == 100
                && input.ExternalMetadataColumns[1].Id == "5501" && input.ExternalMetadataColumns[1].DataType == "i8",
                "UI-697: Workbench refresh saves destination columns with original numeric mappings and no new output");
            var external = input.ExternalMetadataColumns[0];
            external.RefId = "ExternalColumns[ID]";
            input.InputColumns[1].ExternalMetadataColumnId = "ExternalColumns[id]";
            var edits = input.ExternalMetadataColumns.Select(c => new DataFlowColumnEdit("", c.Name, c.DataType,
                c.Length, c.Precision, c.Scale, c.CodePage)).ToList();
            DataFlowPipelineEditor.ApplyRefreshedColumns(destination, edits);
            check(input.ExternalMetadataColumns[0] == external && input.InputColumns[1].ExternalMetadataColumnId == "ExternalColumns[id]",
                "UI-697: a unique case-insensitive reference still identifies the same saved external column");
            input.ExternalMetadataColumns[1].RefId = "ExternalColumns[Id]";
            try
            {
                DataFlowPipelineEditor.ApplyRefreshedColumns(destination, edits);
                check(false, "UI-697: a folded mapping matching two target IDs must be refused");
            }
            catch (SsisCoreException ex)
            {
                check(ex.Code == SsisErrorCodes.InvalidFormat, "UI-697: ambiguous folded references are refused");
            }
            input.InputColumns[1].ExternalMetadataColumnId = external.RefId;
            DataFlowPipelineEditor.ApplyRefreshedColumns(destination, edits);
            check(input.ExternalMetadataColumns[0] == external, "UI-697: an exact mapping beats a folded collision");
            warehouse.RemoveAt(0);
            try
            {
                await refresh.RefreshMetadataAsync(sinkArgs, CancellationToken.None);
                check(false, "UI-697: removing a mapped target must require an explicit remap");
            }
            catch (SsisCoreException ex)
            {
                check(ex.Code == SsisErrorCodes.InvalidFormat && await File.ReadAllTextAsync(sinkPath) == savedSink,
                    "UI-697: a refresh leaving a dangling input mapping keeps the saved package intact");
            }

            // 1. Workspace Trust refusal: MUST fail closed with SSIS_UNTRUSTED_WORKSPACE when trusted == false!
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.refreshMetadata",
                    JsonSerializer.SerializeToElement(new SsisStudioRefreshMetadataArgs(
                        RootPath: tempDir,
                        PackagePath: dtsxPath,
                        TaskId: "Package\\DFT Load Customers",
                        Trusted: false,
                        ComponentId: "1",
                        FlatFilePath: csvPath), json),
                    json,
                    CancellationToken.None);
                check(false, "Untrusted refreshMetadata must throw SSIS_UNTRUSTED_WORKSPACE");
            }
            catch (RequestException ex)
            {
                check(ex.Code == "SSIS_UNTRUSTED_WORKSPACE", $"Untrusted refreshMetadata refused with {ex.Code}");
            }

            // 2. Flat File inference fallback (trusted=true, workspace-contained CSV)
            var ffResult = (SsisStudioRefreshMetadataResult)await dispatcher.DispatchAsync(
                "ssisStudio.refreshMetadata",
                JsonSerializer.SerializeToElement(new SsisStudioRefreshMetadataArgs(
                    RootPath: tempDir,
                    PackagePath: dtsxPath,
                    TaskId: "Package\\DFT Load Customers",
                    Trusted: true,
                    ComponentId: "1",
                    FlatFilePath: csvPath,
                    PersistToDisk: true), json),
                json,
                CancellationToken.None);
            check(ffResult.Ok && ffResult.Engine == "flatfile", $"Flat File refresh used engine {ffResult.Engine}");
            check(ffResult.UpdatedColumnCount == 5, $"Inferred 5 columns from CSV (got {ffResult.UpdatedColumnCount})");
            var refreshedSource = ffResult.DataFlow!.Components.Single(c => c.Name == "OLE DB Source");
            check(refreshedSource.Columns.Any(c => c.Name == "CustomerId" && c.LineageId == "10" && c.DataType == "i4"),
                "Flat File refresh preserved existing lineageId=10 for CustomerId and inferred i4");
            check(refreshedSource.Columns.Any(c => c.Name == "Balance" && c.DataType == "numeric"),
                "Flat File refresh inferred numeric for Balance");
            check(refreshedSource.Columns.Any(c => c.Name == "IsActive" && c.DataType == "bool"),
                "Flat File refresh inferred bool for IsActive");

            // 3. SsisPathGuard defense-in-depth on Flat File path traversal & UNC path
            foreach (var badPath in new[] { Path.Combine(tempDir, "..", "outside.csv"), @"\\evil-host\share\leak.csv" })
            {
                try
                {
                    var badRes = (SsisStudioRefreshMetadataResult)await dispatcher.DispatchAsync(
                        "ssisStudio.refreshMetadata",
                        JsonSerializer.SerializeToElement(new SsisStudioRefreshMetadataArgs(
                            RootPath: tempDir,
                            PackagePath: dtsxPath,
                            TaskId: "Package\\DFT Load Customers",
                            Trusted: true,
                            ComponentId: "1",
                            FlatFilePath: badPath), json),
                        json,
                        CancellationToken.None);
                    check(!badRes.Ok && badRes.Code == SsisErrorCodes.PathViolation,
                        $"Unsafe Flat File path returned refusal {badRes.Code}: {badPath}");
                }
                catch (RequestException ex)
                {
                    check(ex.Code == SsisErrorCodes.PathViolation,
                        $"Refused unsafe Flat File path ({badPath}) with {ex.Code}");
                }
            }

            // 4. Host-refreshed columns injection path (Windows SsisHost result applied cleanly in memory)
            var hostResult = (SsisStudioRefreshMetadataResult)await dispatcher.DispatchAsync(
                "ssisStudio.refreshMetadata",
                JsonSerializer.SerializeToElement(new SsisStudioRefreshMetadataArgs(
                    RootPath: tempDir,
                    PackagePath: dtsxPath,
                    TaskId: "Package\\DFT Load Customers",
                    Trusted: true,
                    ComponentId: "1",
                    PersistToDisk: false,
                    HostRefreshedColumns:
                    [
                        new SsisStudioDataFlowColumnEditDto("CustomerId", DataType: "i8"),
                        new SsisStudioDataFlowColumnEditDto("EmailAddress", DataType: "wstr", Length: 255)
                    ]), json),
                json,
                CancellationToken.None);
            check(hostResult.Ok && hostResult.Engine == "ssishost", "Host-refreshed columns report ssishost engine");
            check(hostResult.UpdatedColumnCount == 2, "Host-refreshed columns applied 2 columns");
            check(hostResult.DataFlow!.Components.Single(c => c.Name == "OLE DB Source").Columns.Any(c => c.Name == "CustomerId" && c.LineageId == "10" && c.DataType == "i8"),
                "Host refresh preserved CustomerId lineageId=10 while updating type to i8");

            // 5. Fail-closed encryption checks: UserKey (ProtectionLevel=4 with EncryptedData) and locked EncryptAllWithPassword (3) MUST fail closed!
            var userKeyPath = Path.Combine(tempDir, "UserKeyPkg.dtsx");
            await File.WriteAllTextAsync(userKeyPath,
                "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"4\" DTS:ObjectName=\"UserKeyPkg\"><EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>AAAA</CipherValue></CipherData></EncryptedData></DTS:Executable>");
            try
            {
                var ukRes = (SsisStudioRefreshMetadataResult)await dispatcher.DispatchAsync(
                    "ssisStudio.refreshMetadata",
                    JsonSerializer.SerializeToElement(new SsisStudioRefreshMetadataArgs(
                        RootPath: tempDir,
                        PackagePath: userKeyPath,
                        TaskId: "Package\\DFT Load Customers",
                        Trusted: true,
                        ComponentId: "1",
                        FlatFilePath: csvPath), json),
                    json,
                    CancellationToken.None);
                check(!ukRes.Ok && ukRes.Code == SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    $"UserKey package failed closed with {ukRes.Code}");
            }
            catch (RequestException ex)
            {
                check(ex.Code == SsisCryptoErrorCodes.UnsupportedProtectionLevel, $"UserKey package failed closed with {ex.Code}");
            }

            var pwdPath = Path.Combine(tempDir, "LockedPwdPkg.dtsx");
            await File.WriteAllTextAsync(pwdPath,
                "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"3\" DTS:ObjectName=\"LockedPwd\"><EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>AAAA</CipherValue></CipherData></EncryptedData></DTS:Executable>");
            try
            {
                var pwdRes = (SsisStudioRefreshMetadataResult)await dispatcher.DispatchAsync(
                    "ssisStudio.refreshMetadata",
                    JsonSerializer.SerializeToElement(new SsisStudioRefreshMetadataArgs(
                        RootPath: tempDir,
                        PackagePath: pwdPath,
                        TaskId: "Package\\DFT Load Customers",
                        Trusted: true,
                        ComponentId: "1",
                        FlatFilePath: csvPath), json),
                    json,
                    CancellationToken.None);
                check(!pwdRes.Ok && pwdRes.Code == SsisErrorCodes.InvalidPassword,
                    $"Locked password package failed closed with {pwdRes.Code}");
            }
            catch (RequestException ex)
            {
                check(ex.Code == SsisErrorCodes.InvalidPassword, $"Locked password package failed closed with {ex.Code}");
            }

            // 6. Providers.cs SQL-Server-only parity via SqlService with a stub BigQuery connectionId!
            using var sqlService = new SqlService();
            var bqConnId = Guid.NewGuid().ToString();
            sqlService.ConnectionProvider = id => id == bqConnId ? Providers.BigQuery : Providers.SqlServer;
            try
            {
                await sqlService.DispatchAsync(
                    "ssisStudio.refreshMetadata",
                    JsonSerializer.SerializeToElement(new SsisStudioRefreshMetadataArgs(
                        RootPath: tempDir,
                        PackagePath: dtsxPath,
                        TaskId: "Package\\DFT Load Customers",
                        Trusted: true,
                        ComponentId: "1",
                        ConnectionId: bqConnId), json),
                    json);
                check(false, "BigQuery connectionId should be rejected by Providers.cs for ssisStudio.refreshMetadata");
            }
            catch (RequestException ex)
            {
                check(ex.Code == "UNSUPPORTED_PROVIDER", $"BigQuery connectionId refused with {ex.Code} (expected UNSUPPORTED_PROVIDER)");
            }
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckRound1RegressionsAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        // 1. Medium #6: Reverse XML component order still sorts hops topologically,
        //    excludes OriginComponentId from UpstreamComponentIds, and prefers raw Expression #{...} over FriendlyExpression.
        var reverseXml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="ReverseOrder" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Reverse" DTS:DTSID="{REV-1}" DTS:refId="Package\DFT Reverse">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="3" refId="Package\DFT Reverse\Dest" name="Dest" componentClassID="Microsoft.OLEDBDestination">
                          <inputs>
                            <input id="300" name="Dest Input">
                              <inputColumns>
                                <inputColumn id="3001" cachedName="CleanEmail" lineageId="30" />
                              </inputColumns>
                            </input>
                          </inputs>
                        </component>
                        <component id="2" refId="Package\DFT Reverse\Derived" name="Derived" componentClassID="Microsoft.DerivedColumn">
                          <inputs>
                            <input id="200" name="Derived Input">
                              <inputColumns>
                                <inputColumn id="2001" cachedName="Email" lineageId="11" />
                                <inputColumn id="2002" cachedName="Email" lineageId="12" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="201" name="Derived Output" synchronousInputId="200">
                              <outputColumns>
                                <outputColumn id="2011" name="CleanEmail" lineageId="30" dataType="wstr" length="100">
                                  <properties>
                                    <property name="FriendlyExpression">LOWER([Email])</property>
                                    <property name="Expression">LOWER(#12)</property>
                                  </properties>
                                </outputColumn>
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="1" refId="Package\DFT Reverse\Src" name="Src" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="101" name="Src Output">
                              <outputColumns>
                                <outputColumn id="1001" name="Email" lineageId="11" dataType="wstr" length="100" />
                                <outputColumn id="1002" name="Email" lineageId="12" dataType="wstr" length="100" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" name="Src to Derived" startId="101" endId="200" />
                        <path id="p2" name="Derived to Dest" startId="201" endId="300" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;
        var revPkg = DtsxSerializer.Parse(reverseXml);
        var revTask = DataFlowPipelineEditor.FindDataFlowTask(revPkg, "{REV-1}");
        check(revTask?.DataFlow is not null, "Found reverse-ordered Data Flow task");
        var revGraph = DataFlowLineageEngine.Analyze(revTask!.DataFlow!);
        var cleanTrace = revGraph.TracesByLineageId["30"];
        check(cleanTrace.Hops.Count == 3
            && cleanTrace.Hops[0].ComponentName == "Src"
            && cleanTrace.Hops[1].ComponentName == "Derived"
            && cleanTrace.Hops[2].ComponentName == "Dest",
            $"Reverse-XML hops sorted topologically: {string.Join(" -> ", cleanTrace.Hops.Select(h => h.ComponentName))}");
        check(!cleanTrace.UpstreamComponentIds.Contains(cleanTrace.OriginComponentId, StringComparer.OrdinalIgnoreCase),
            "OriginComponentId is excluded from UpstreamComponentIds");
        check(cleanTrace.HighlightedLineageIds.Contains("12") && !cleanTrace.HighlightedLineageIds.Contains("11"),
            "Raw Expression (#12) took precedence over ambiguous FriendlyExpression ([Email])");

        // 2. Medium #10: Empty lineageId on update does NOT match/overwrite existing column with empty lineageId.
        var emptyLidOutput = new DtsxComponentOutput
        {
            Id = "10",
            Name = "Out",
            OutputColumns =
            [
                new DtsxPipelineColumn { Id = "1", Name = "ExistingBroken", LineageId = "", DataType = "i4" }
            ]
        };
        var emptyLidComp = new DtsxPipelineComponent
        {
            Id = "1",
            Name = "Src",
            ComponentClassId = "Microsoft.OLEDBSource",
            Outputs = [emptyLidOutput]
        };
        var emptyLidTask = new DtsxExecutable
        {
            CreationName = "Microsoft.Pipeline",
            ExecutableType = "Microsoft.Pipeline",
            ObjectName = "DFT EmptyLid",
            DtsId = "{EMPTY-1}",
            DataFlow = new DtsxDataFlowPipeline { Components = [emptyLidComp] }
        };
        DataFlowPipelineEditor.MergePipelineEdits(
            emptyLidTask,
            [
                new DataFlowComponentEdit(
                    Id: "1",
                    RefId: "",
                    Name: "Src",
                    ComponentClassId: "Microsoft.OLEDBSource",
                    Description: null,
                    OutputColumns: [new DataFlowColumnEdit(LineageId: "", Name: "BrandNewCol", DataType: "wstr", Length: 40, Precision: null, Scale: null, CodePage: null)])
            ],
            []);
        check(emptyLidOutput.OutputColumns.Count == 2
            && emptyLidOutput.OutputColumns[0].Name == "ExistingBroken"
            && emptyLidOutput.OutputColumns[1].Name == "BrandNewCol"
            && !string.IsNullOrWhiteSpace(emptyLidOutput.OutputColumns[1].LineageId),
            "ApplyOutputColumnUpdates does not collide on empty LineageId");

        // 2b. UI-018 (M2): Newly created components with explicit OutputDetails keep exact declared outputs
        //     (no spurious error output on ScriptComponent Source, no duplicate error output on 3rd-party extensions),
        //     while existing components still preserve omitted error outputs.
        var explicitOutTask = new DtsxExecutable
        {
            CreationName = "Microsoft.Pipeline",
            ExecutableType = "Microsoft.Pipeline",
            ObjectName = "DFT ExplicitOutputs",
            RefId = "Package\\DFT ExplicitOutputs",
            DtsId = "{EXPLICIT-OUT-1}",
            DataFlow = new DtsxDataFlowPipeline()
        };
        DataFlowPipelineEditor.MergePipelineEdits(
            explicitOutTask,
            [
                new DataFlowComponentEdit(
                    Id: "Package\\DFT ExplicitOutputs\\API Reader",
                    RefId: "Package\\DFT ExplicitOutputs\\API Reader",
                    Name: "API Reader",
                    ComponentClassId: "Microsoft.ManagedComponentHost",
                    Description: null,
                    Properties: [new DataFlowPropertyEdit("UserComponentTypeName", "Microsoft.ScriptComponentHost", "System.String")],
                    InputDetails: [],
                    OutputDetails: [new DataFlowOutputDetailEdit(
                        Id: "Package\\DFT ExplicitOutputs\\API Reader.Outputs[Output 0]",
                        Name: "Output 0",
                        IsErrorOut: false,
                        RefId: "Package\\DFT ExplicitOutputs\\API Reader.Outputs[Output 0]",
                        OutputColumns: [],
                        ExternalMetadataColumns: [])]),
                new DataFlowComponentEdit(
                    Id: "Package\\DFT ExplicitOutputs\\Azure Source",
                    RefId: "Package\\DFT ExplicitOutputs\\Azure Source",
                    Name: "Azure Source",
                    ComponentClassId: "Microsoft.ManagedComponentHost",
                    Description: null,
                    Properties: [new DataFlowPropertyEdit("UserComponentTypeName", "Acme.AzureSource, Acme", "System.String")],
                    InputDetails: [],
                    OutputDetails: [
                        new DataFlowOutputDetailEdit(
                            Id: "Package\\DFT ExplicitOutputs\\Azure Source.Outputs[Azure Source Output]",
                            Name: "Azure Source Output",
                            IsErrorOut: false,
                            RefId: "Package\\DFT ExplicitOutputs\\Azure Source.Outputs[Azure Source Output]",
                            OutputColumns: [],
                            ExternalMetadataColumns: []),
                        new DataFlowOutputDetailEdit(
                            Id: "Package\\DFT ExplicitOutputs\\Azure Source.Outputs[Azure Source Error Output]",
                            Name: "Azure Source Error Output",
                            IsErrorOut: true,
                            RefId: "Package\\DFT ExplicitOutputs\\Azure Source.Outputs[Azure Source Error Output]",
                            OutputColumns: [
                                new DataFlowColumnDetailEdit("ErrorCode", DataType: "i4"),
                                new DataFlowColumnDetailEdit("ErrorColumn", DataType: "i4"),
                            ],
                            ExternalMetadataColumns: []),
                    ]),
            ],
            []);
        var apiReader = explicitOutTask.DataFlow.Components.Single(c => c.Name == "API Reader");
        var azureSrc = explicitOutTask.DataFlow.Components.Single(c => c.Name == "Azure Source");
        check(apiReader.Outputs.Count == 1 && !apiReader.Outputs[0].IsErrorOut,
            "UI-018: new ScriptComponent Source with explicit OutputDetails does not get a spurious error output");
        check(azureSrc.Outputs.Count(o => o.IsErrorOut) == 1 && azureSrc.Outputs.Single(o => o.IsErrorOut).Name == "Azure Source Error Output",
            "UI-018: new 3rd-party extension with explicit error output does not get a duplicate error output");

        // Re-editing an existing component omitting error outputs still preserves its existing error output
        DataFlowPipelineEditor.MergePipelineEdits(
            explicitOutTask,
            [
                new DataFlowComponentEdit(
                    Id: "Package\\DFT ExplicitOutputs\\Azure Source",
                    RefId: "Package\\DFT ExplicitOutputs\\Azure Source",
                    Name: "Azure Source",
                    ComponentClassId: "Microsoft.ManagedComponentHost",
                    Description: null,
                    OutputDetails: [
                        new DataFlowOutputDetailEdit(
                            Id: "Package\\DFT ExplicitOutputs\\Azure Source.Outputs[Azure Source Output]",
                            Name: "Azure Source Output",
                            IsErrorOut: false,
                            RefId: "Package\\DFT ExplicitOutputs\\Azure Source.Outputs[Azure Source Output]",
                            OutputColumns: [],
                            ExternalMetadataColumns: []),
                    ]),
            ],
            []);
        var azureSrcAfterEdit = explicitOutTask.DataFlow.Components.Single(c => c.Name == "Azure Source");
        check(azureSrcAfterEdit.Outputs.Count(o => o.IsErrorOut) == 1,
            "UI-018: editing an existing component while omitting error outputs still preserves its existing error output");

        // So does an edit that brings another error output.
        DataFlowPipelineEditor.MergePipelineEdits(
            explicitOutTask,
            [
                new DataFlowComponentEdit(
                    Id: "Package\\DFT ExplicitOutputs\\Azure Source",
                    RefId: "Package\\DFT ExplicitOutputs\\Azure Source",
                    Name: "Azure Source",
                    ComponentClassId: "Microsoft.ManagedComponentHost",
                    Description: null,
                    OutputDetails: [
                        new DataFlowOutputDetailEdit(
                            Id: "Package\\DFT ExplicitOutputs\\Azure Source.Outputs[Rejected Rows]",
                            Name: "Rejected Rows",
                            IsErrorOut: true,
                            RefId: "Package\\DFT ExplicitOutputs\\Azure Source.Outputs[Rejected Rows]",
                            OutputColumns: [],
                            ExternalMetadataColumns: []),
                    ]),
            ],
            []);
        check(explicitOutTask.DataFlow.Components.Single(c => c.Name == "Azure Source").Outputs.Where(o => o.IsErrorOut).Select(o => o.Name)
                .SequenceEqual(["Rejected Rows", "Azure Source Error Output"]),
            "UI-018: an existing component keeps its error output when an edit brings another one");

        // 3. High #3 + High #4 + Medium #9: Sidecar key parity without RefId, colliding names priority,
        //    and structured liveConnectionDescriber (no __TABLE__| hijacking + empty table / >128 length validation).
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-pr3b-reg-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var noRefIdXml = """
                <?xml version="1.0"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="NoRefIdPkg" DTS:ProtectionLevel="0">
                  <DTS:Executables>
                    <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="Shared DFT" DTS:DTSID="{TASK-A}">
                      <DTS:ObjectData>
                        <pipeline version="1">
                          <components>
                            <component id="10" name="DupSrc" componentClassID="Microsoft.OLEDBSource">
                              <outputs>
                                <output id="101" name="Out">
                                  <outputColumns><outputColumn id="1001" name="ColA" lineageId="1" dataType="i4" /></outputColumns>
                                </output>
                              </outputs>
                            </component>
                          </components>
                        </pipeline>
                      </DTS:ObjectData>
                    </DTS:Executable>
                    <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="Shared DFT" DTS:DTSID="{TASK-B}">
                      <DTS:ObjectData>
                        <pipeline version="1">
                          <components>
                            <component id="10" name="DupSrc" componentClassID="Microsoft.OLEDBSource">
                              <outputs>
                                <output id="201" name="Out">
                                  <outputColumns><outputColumn id="2001" name="ColB1" lineageId="2" dataType="i4" /></outputColumns>
                                </output>
                              </outputs>
                            </component>
                            <component id="20" name="DupSrc" componentClassID="Microsoft.OLEDBSource">
                              <outputs>
                                <output id="202" name="Out">
                                  <outputColumns><outputColumn id="2002" name="ColB2" lineageId="3" dataType="i4" /></outputColumns>
                                </output>
                              </outputs>
                            </component>
                          </components>
                        </pipeline>
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """;
            var pkgPath = Path.Combine(tempDir, "NoRefIdPkg.dtsx");
            await File.WriteAllTextAsync(pkgPath, noRefIdXml);

            string? capturedTsql = null;
            string? capturedSchema = null;
            string? capturedTable = null;
            using var wsState = new SsisStudioWorkspaceState();
            var svc = new SsisMetadataRefreshService(
                wsState,
                liveConnectionDescriber: (connId, db, tsql, schema, table, timeout, ct) =>
                {
                    capturedTsql = tsql;
                    capturedSchema = schema;
                    capturedTable = table;
                    return Task.FromResult(new List<DescribedSqlColumn>
                    {
                        new("DescribedCol", "int", null, null, null, true)
                    });
                });

            var loadHandler = new LoadDataFlowHandler(wsState);
            var saveHandler = new SaveDataFlowHandler(wsState);

            // High #3: Save layout for task without RefId, then reload and verify TaskLayout round-trips!
            var saved = (SsisStudioSaveDataFlowResult)await saveHandler.HandleAsync(
                JsonSerializer.SerializeToElement(new SsisStudioSaveDataFlowArgs(
                    RootPath: tempDir,
                    PackagePath: pkgPath,
                    TaskId: "{TASK-B}",
                    Components:
                    [
                        new SsisStudioDataFlowComponentEditDto(Id: "10", Name: "DupSrc", ComponentClassId: "Microsoft.OLEDBSource", RefId: null),
                        new SsisStudioDataFlowComponentEditDto(Id: "20", Name: "DupSrc", ComponentClassId: "Microsoft.OLEDBSource", RefId: null)
                    ],
                    Paths: [],
                    TaskLayout: new SsisStudioCanvasLayoutDto(
                        Nodes: new Dictionary<string, SsisStudioNodeGeometryDto>
                        {
                            ["20"] = new SsisStudioNodeGeometryDto(333, 222, 246, 120)
                        },
                        Annotations: []),
                    CleanGitMode: true), json),
                json,
                CancellationToken.None);
            check(saved.DataFlow.TaskLayout.Nodes.ContainsKey("20") && saved.DataFlow.TaskLayout.Nodes["20"].X == 333,
                "SaveDataFlow persisted TaskLayout under consistent fallback key when RefId is absent");

            var reloaded = (SsisStudioLoadDataFlowResult)await loadHandler.HandleAsync(
                JsonSerializer.SerializeToElement(new SsisStudioLoadDataFlowArgs(tempDir, pkgPath, "{TASK-B}"), json),
                json,
                CancellationToken.None);
            check(reloaded.TaskLayout.Nodes.ContainsKey("20") && reloaded.TaskLayout.Nodes["20"].X == 333,
                "LoadDataFlow reloaded TaskLayout for task without RefId");

            // High #4: Exact DtsId/Id priority on colliding task/component names
            var exactRefresh = await svc.RefreshMetadataAsync(
                new SsisStudioRefreshMetadataArgs(
                    RootPath: tempDir,
                    PackagePath: pkgPath,
                    TaskId: "{TASK-B}",
                    Trusted: true,
                    ComponentId: "20",
                    PersistToDisk: false,
                    HostRefreshedColumns: [new SsisStudioDataFlowColumnEditDto("Target20Col", DataType: "i8")]),
                CancellationToken.None);
            check(exactRefresh.Ok && exactRefresh.ComponentId == "20"
                && exactRefresh.DataFlow!.Components.Single(c => c.Id == "20").Columns.Any(c => c.Name == "Target20Col")
                && exactRefresh.DataFlow.Components.Single(c => c.Id == "10").Columns.All(c => c.Name != "Target20Col"),
                "Exact DtsId/Id matching targeted component 20 on {TASK-B} without mutating colliding component 10");

            // The designer's ids carry the name its task has there, saved or not, and keep the name a component was saved under.
            var renamedPath = Path.Combine(tempDir, "RenamedTask.dtsx");
            await File.WriteAllTextAsync(renamedPath, """
                <?xml version="1.0"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="RenamedTask" DTS:ProtectionLevel="0">
                  <DTS:Executables>
                    <DTS:Executable DTS:refId="Package\Load" DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="Load" DTS:DTSID="{TASK-R}">
                      <DTS:ObjectData>
                        <pipeline version="1">
                          <components>
                            <component refId="Package\Load\A" name="C" componentClassID="Microsoft.OLEDBSource">
                              <outputs><output refId="Package\Load\A.Outputs[Out]" name="Out" /></outputs>
                            </component>
                            <component refId="Package\Load\C" name="A" componentClassID="Microsoft.OLEDBSource">
                              <outputs><output refId="Package\Load\C.Outputs[Out]" name="Out" /></outputs>
                            </component>
                          </components>
                        </pipeline>
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """);
            foreach (var (asked, found) in new[] { (@"Package\Load\C", @"Package\Load\C"), (@"Package\Renamed\C", @"Package\Load\C"), (@"Package\Seq\Load\A", @"Package\Load\A"), ("A", @"Package\Load\C") })
            {
                var refreshed = await svc.RefreshMetadataAsync(
                    new SsisStudioRefreshMetadataArgs(
                        RootPath: tempDir,
                        PackagePath: renamedPath,
                        TaskId: "{TASK-R}",
                        Trusted: true,
                        ComponentId: asked,
                        PersistToDisk: false,
                        HostRefreshedColumns: [new SsisStudioDataFlowColumnEditDto("Fresh", DataType: "i8")]),
                    CancellationToken.None);
                check(refreshed.Ok && refreshed.ComponentId == found
                    && refreshed.DataFlow!.Components.Where(c => c.Columns.Any(column => column.Name == "Fresh")).Select(c => c.Id).SequenceEqual([found]),
                    $"Metadata Refresh of {asked} reads the component saved as {found}");
            }

            // Medium #9: Structured describer does NOT misinterpret "__TABLE__|..." in sqlCommand as a table!
            var literalSqlRes = await svc.RefreshMetadataAsync(
                new SsisStudioRefreshMetadataArgs(
                    RootPath: tempDir,
                    PackagePath: pkgPath,
                    TaskId: "{TASK-B}",
                    Trusted: true,
                    ComponentId: "20",
                    ConnectionId: Guid.NewGuid().ToString(),
                    SqlCommand: "SELECT '__TABLE__|dbo.Customers' AS Tag",
                    PersistToDisk: false),
                CancellationToken.None);
            check(literalSqlRes.Ok
                && capturedTsql == "SELECT '__TABLE__|dbo.Customers' AS Tag"
                && capturedSchema is null && capturedTable is null,
                "Structured liveConnectionDescriber kept __TABLE__| SQL literal in tsql parameter (no magic-string routing)");

            // Medium #9: Reject empty table name ("dbo.") and oversized >128 char identifier with INVALID_PARAMS!
            foreach (var badTable in new[] { "dbo.", new string('a', 129) })
            {
                try
                {
                    await svc.RefreshMetadataAsync(
                        new SsisStudioRefreshMetadataArgs(
                            RootPath: tempDir,
                            PackagePath: pkgPath,
                            TaskId: "{TASK-B}",
                            Trusted: true,
                            ComponentId: "20",
                            ConnectionId: Guid.NewGuid().ToString(),
                            TableName: badTable,
                            PersistToDisk: false),
                        CancellationToken.None);
                    check(false, $"Invalid tableName '{badTable}' should have thrown INVALID_PARAMS");
                }
                catch (RequestException ex)
                {
                    check(ex.Code == "INVALID_PARAMS", $"Invalid tableName rejected with {ex.Code}");
                }
            }
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static string BuildRichPipelinePackageXml(int protectionLevel = 0) => $$"""
        <?xml version="1.0"?>
        <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
            DTS:ExecutableType="Microsoft.Package"
            DTS:ObjectName="Customers"
            DTS:ProtectionLevel="{{protectionLevel}}"
            DTS:refId="Package">
          <DTS:Executables>
            <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline"
                DTS:ObjectName="DFT Load Customers"
                DTS:DTSID="{11111111-2222-3333-4444-555555555555}"
                DTS:refId="Package\DFT Load Customers">
              <DTS:ObjectData>
                <pipeline version="1">
                  <components>
                    <component id="1" refId="Package\DFT Load Customers\OLE DB Source" name="OLE DB Source" componentClassID="Microsoft.OLEDBSource" customVendorAttr="keep-me">
                      <properties>
                        <property name="SqlCommand">SELECT CustomerId, FullName, RegionId FROM dbo.Customers</property>
                        <property name="CustomOpaqueProp">PreserveMe123</property>
                      </properties>
                      <connections>
                        <connection name="OleDbConnection" connectionManagerRefId="Package.ConnectionManagers[SalesDB]" />
                      </connections>
                      <outputs>
                        <output id="101" refId="Package\DFT Load Customers\OLE DB Source.Outputs[OLE DB Source Output]" name="OLE DB Source Output">
                          <outputColumns>
                            <outputColumn id="1001" name="CustomerId" lineageId="10" dataType="i4" />
                            <outputColumn id="1002" name="FullName" lineageId="11" dataType="wstr" length="100" />
                            <outputColumn id="1003" name="RegionId" lineageId="12" dataType="i4" />
                          </outputColumns>
                        </output>
                        <output id="102" refId="Package\DFT Load Customers\OLE DB Source.Outputs[OLE DB Source Error Output]" name="OLE DB Source Error Output" isErrorOut="true">
                          <outputColumns>
                            <outputColumn id="1010" name="CustomerId" lineageId="10" dataType="i4" />
                            <outputColumn id="1011" name="ErrorCode" lineageId="901" dataType="i4" />
                            <outputColumn id="1012" name="ErrorColumn" lineageId="902" dataType="i4" />
                          </outputColumns>
                        </output>
                      </outputs>
                    </component>

                    <component id="2" refId="Package\DFT Load Customers\Lookup Region" name="Lookup Region" componentClassID="Microsoft.Lookup">
                      <inputs>
                        <input id="200" refId="Package\DFT Load Customers\Lookup Region.Inputs[Lookup Input]" name="Lookup Input">
                          <inputColumns>
                            <inputColumn id="2001" cachedName="RegionId" lineageId="12">
                              <properties>
                                <property name="JoinToReferenceColumn">RegionId</property>
                              </properties>
                            </inputColumn>
                          </inputColumns>
                        </input>
                      </inputs>
                      <outputs>
                        <output id="201" refId="Package\DFT Load Customers\Lookup Region.Outputs[Lookup Match Output]" name="Lookup Match Output" synchronousInputId="200">
                          <outputColumns>
                            <outputColumn id="2011" name="RegionName" lineageId="20" dataType="wstr" length="60">
                              <properties>
                                <property name="CopyFromReferenceColumn">RegionName</property>
                              </properties>
                            </outputColumn>
                          </outputColumns>
                        </output>
                        <output id="202" refId="Package\DFT Load Customers\Lookup Region.Outputs[Lookup Error Output]" name="Lookup Error Output" isErrorOut="true" synchronousInputId="200">
                          <outputColumns>
                            <outputColumn id="2021" name="ErrorCode" lineageId="911" dataType="i4" />
                            <outputColumn id="2022" name="ErrorColumn" lineageId="912" dataType="i4" />
                          </outputColumns>
                        </output>
                      </outputs>
                    </component>

                    <component id="3" refId="Package\DFT Load Customers\Derived Column" name="Derived Column" componentClassID="Microsoft.DerivedColumn">
                      <inputs>
                        <input id="300" refId="Package\DFT Load Customers\Derived Column.Inputs[Derived Column Input]" name="Derived Column Input">
                          <inputColumns>
                            <inputColumn id="3001" cachedName="FullName" name="CustomerFullName" lineageId="11" />
                          </inputColumns>
                        </input>
                      </inputs>
                      <outputs>
                        <output id="301" refId="Package\DFT Load Customers\Derived Column.Outputs[Derived Column Output]" name="Derived Column Output" synchronousInputId="300">
                          <outputColumns>
                            <outputColumn id="3011" name="DisplayName" lineageId="30" dataType="wstr" length="100">
                              <properties>
                                <property name="FriendlyExpression">UPPER([FullName])</property>
                                <property name="Expression">UPPER(#11)</property>
                              </properties>
                            </outputColumn>
                          </outputColumns>
                        </output>
                      </outputs>
                    </component>

                    <component id="4" refId="Package\DFT Load Customers\Data Conversion" name="Data Conversion" componentClassID="Microsoft.DataConvert">
                      <inputs>
                        <input id="400" refId="Package\DFT Load Customers\Data Conversion.Inputs[Data Conversion Input]" name="Data Conversion Input">
                          <inputColumns>
                            <inputColumn id="4001" cachedName="DisplayName" lineageId="30" />
                          </inputColumns>
                        </input>
                      </inputs>
                      <outputs>
                        <output id="401" refId="Package\DFT Load Customers\Data Conversion.Outputs[Data Conversion Output]" name="Data Conversion Output" synchronousInputId="400">
                          <outputColumns>
                            <outputColumn id="4011" name="NarrowName" lineageId="40" dataType="wstr" length="40">
                              <properties>
                                <property name="SourceInputColumnLineageID">#30</property>
                              </properties>
                            </outputColumn>
                          </outputColumns>
                        </output>
                      </outputs>
                    </component>

                    <component id="5" refId="Package\DFT Load Customers\OLE DB Destination" name="OLE DB Destination" componentClassID="Microsoft.OLEDBDestination">
                      <inputs>
                        <input id="500" refId="Package\DFT Load Customers\OLE DB Destination.Inputs[OLE DB Destination Input]" name="OLE DB Destination Input">
                          <inputColumns>
                            <inputColumn id="5001" cachedName="CustomerId" lineageId="10" externalMetadataColumnId="5501" />
                            <inputColumn id="5002" cachedName="NarrowName" lineageId="40" externalMetadataColumnId="5502" />
                            <inputColumn id="5003" cachedName="RegionName" lineageId="20" externalMetadataColumnId="5503" />
                          </inputColumns>
                          <externalMetadataColumns>
                            <externalMetadataColumn id="5501" name="CustomerKey" dataType="i4" />
                            <externalMetadataColumn id="5502" name="CustomerName" dataType="wstr" length="40" />
                            <externalMetadataColumn id="5503" name="Region" dataType="wstr" length="60" />
                          </externalMetadataColumns>
                        </input>
                      </inputs>
                    </component>

                    <component id="6" refId="Package\DFT Load Customers\Error File Destination" name="Error File Destination" componentClassID="Microsoft.FlatFileDestination">
                      <inputs>
                        <input id="600" refId="Package\DFT Load Customers\Error File Destination.Inputs[Flat File Destination Input]" name="Flat File Destination Input">
                          <inputColumns>
                            <inputColumn id="6001" cachedName="CustomerId" lineageId="10" />
                            <inputColumn id="6002" cachedName="ErrorCode" lineageId="911" />
                            <inputColumn id="6003" cachedName="ErrorColumn" lineageId="912" />
                          </inputColumns>
                        </input>
                      </inputs>
                    </component>
                  </components>
                  <paths>
                    <path id="p1" name="Source to Lookup" startId="101" endId="200" />
                    <path id="p2" name="Lookup Match to Derived" startId="201" endId="300" />
                    <path id="p3" name="Derived to Data Conversion" startId="301" endId="400" />
                    <path id="p4" name="Data Conversion to Dest" startId="401" endId="500" />
                    <path id="p5" name="Lookup Error to Error File" startId="202" endId="600" />
                  </paths>
                </pipeline>
              </DTS:ObjectData>
            </DTS:Executable>
          </DTS:Executables>
        </DTS:Executable>
        """;
}
