using System.Text.Json;
using Varia.Backend.Protocol;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.DataFlow;

namespace Varia.Backend.Tests;

internal static class SsisSchemaPropagationChecks
{
    public const string Argument = "--ssis-schema-propagation-checks";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        CheckDispatchAndLaneParity(check);
        CheckPassThroughBranchingDiamondAndCachedAttrs(check);
        CheckUnionAllMultiInputParityAndWidening(check);
        CheckMergeJoinSortAndKeyParity(check);
        CheckAggregatePivotUnpivotHandling(check);
        CheckDataConversionPreservesTargetAndFlagsInvalidOrNarrowing(check);
        CheckLookupJoinParityAndCopyReplaceOutputs(check);
        CheckScriptComponentRebuildWarning(check);
        CheckDerivedColumnAndDestinationDriftAndBreakingRemoval(check);
        CheckCycleDetectedSafety(check);
        CheckBoundedChangeIdTruncationAndExpressionPreview(check);
        CheckSiblingBranchIsolation(check);
        await CheckInMemoryBackendHandlersPreserveUnsavedEditsWithoutDiskWriteAsync(check, json);
    }

    private static void CheckDispatchAndLaneParity(Action<bool, string> check)
    {
        string[] methods =
        [
            "ssisStudio.planSchemaPropagation",
            "ssisStudio.applySchemaPropagation",
        ];

        using var service = new SqlService();
        foreach (var method in methods)
        {
            check(SqlService.MethodNames.Contains(method), $"MethodNames contains {method}");
            check(service.LaneOf(method) == RequestLane.SsisStudio, $"{method} routes to SsisStudio lane");
            check(Providers.Of(method).SequenceEqual([Providers.SqlServer]), $"{method} defaults to SqlServerOnly in Providers.cs");
            check(!SqlService.SensitiveMethods.Contains(method), $"{method} is not in SensitiveMethods");
            check(!SqlService.SensitiveResponseMethods.Contains(method), $"{method} is not in SensitiveResponseMethods");
        }
    }

    private static void CheckPassThroughBranchingDiamondAndCachedAttrs(Action<bool, string> check)
    {
        // Diamond/branching DAG: Source -> Multicast -> [Sort -> Conditional Split -> DestA, Derived (non-overridden) -> DestB]
        // Source FullName widened from wstr(50) -> wstr(200); Sort is async so Hop 2/3 must see updated wstr(200)!
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="BranchPkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Branch" DTS:DTSID="{11111111-1111-1111-1111-111111111111}" DTS:refId="Package\DFT Branch">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT Branch\Source" name="Source" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="10" refId="Package\DFT Branch\Source.Outputs[Out]" name="Out">
                              <outputColumns>
                                <outputColumn id="101" name="FullName" lineageId="100" dataType="wstr" length="200" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="2" refId="Package\DFT Branch\Multicast" name="Multicast" componentClassID="Microsoft.Multicast">
                          <inputs>
                            <input id="20" refId="Package\DFT Branch\Multicast.Inputs[In]" name="In">
                              <inputColumns>
                                <inputColumn id="201" cachedName="FullName" cachedDataType="wstr" cachedLength="50" lineageId="100" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="21" refId="Package\DFT Branch\Multicast.Outputs[Out1]" name="Out1" synchronousInputId="20" />
                            <output id="22" refId="Package\DFT Branch\Multicast.Outputs[Out2]" name="Out2" synchronousInputId="20" />
                          </outputs>
                        </component>
                        <component id="3" refId="Package\DFT Branch\Sort" name="Sort" componentClassID="Microsoft.Sort">
                          <inputs>
                            <input id="30" refId="Package\DFT Branch\Sort.Inputs[In]" name="In">
                              <inputColumns>
                                <inputColumn id="301" cachedName="FullName" cachedDataType="wstr" cachedLength="50" lineageId="100" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="31" refId="Package\DFT Branch\Sort.Outputs[Out]" name="Out" isSorted="true">
                              <outputColumns>
                                <outputColumn id="311" name="FullName" lineageId="300" dataType="wstr" length="50" sortKeyPosition="1">
                                  <properties>
                                    <property name="SortColumnId">#{100}</property>
                                  </properties>
                                </outputColumn>
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="4" refId="Package\DFT Branch\Split" name="Split" componentClassID="Microsoft.ConditionalSplit">
                          <inputs>
                            <input id="40" refId="Package\DFT Branch\Split.Inputs[In]" name="In">
                              <inputColumns>
                                <inputColumn id="401" cachedName="FullName" cachedDataType="wstr" cachedLength="50" lineageId="300" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="41" refId="Package\DFT Branch\Split.Outputs[Valid]" name="Valid" synchronousInputId="40">
                              <properties>
                                <property name="Expression">LEN(#{300}) &gt; 0</property>
                                <property name="FriendlyExpression">LEN([FullName]) &gt; 0</property>
                              </properties>
                            </output>
                          </outputs>
                        </component>
                        <component id="5" refId="Package\DFT Branch\Derived Pass" name="Derived Pass" componentClassID="Microsoft.DerivedColumn">
                          <inputs>
                            <input id="50" refId="Package\DFT Branch\Derived Pass.Inputs[In]" name="In">
                              <inputColumns>
                                <inputColumn id="501" cachedName="FullName" cachedDataType="wstr" cachedLength="50" lineageId="100" usageType="readOnly" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="51" refId="Package\DFT Branch\Derived Pass.Outputs[Out]" name="Out" synchronousInputId="50" />
                          </outputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" startId="10" endId="20" />
                        <path id="p2" startId="21" endId="30" />
                        <path id="p3" startId="31" endId="40" />
                        <path id="p4" startId="22" endId="50" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var df = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT Branch")!.DataFlow!;
        var plan = DataFlowSchemaPropagator.Plan(df, "Package\\DFT Branch\\Source");

        check(!plan.HasCycles, "Branching DAG has no cycles");
        check(plan.SafeCount >= 5, $"Expected >= 5 safe pass-through changes (Multicast, Sort in, Sort out, Split in, Derived in), got {plan.SafeCount}");
        check(plan.Changes.Any(c => c.ComponentName == "Multicast" && c.Severity == SchemaPropagationSeverity.Safe && c.DefaultSelected),
            "Multicast pass-through sync is safe & auto-selected");
        check(plan.Changes.Any(c => c.ComponentName == "Sort" && c.ChangeKind == SchemaPropagationChangeKinds.SyncOutputColumn && c.AfterType == "wstr(200)"),
            "Sort async output column updates from wstr(50) to wstr(200)");
        check(plan.Changes.Any(c => c.ComponentName == "Split" && c.ChangeKind == SchemaPropagationChangeKinds.SyncInputColumn && c.AfterType == "wstr(200)"),
            "Conditional Split downstream of Sort sees propagated wstr(200) in single pass");
        check(plan.Changes.Any(c => c.ComponentName == "Derived Pass" && c.ChangeKind == SchemaPropagationChangeKinds.SyncInputColumn && c.Severity == SchemaPropagationSeverity.Safe),
            "Non-overridden readOnly Derived Column input sync is safe");

        var safeIds = plan.Changes.Where(c => c.DefaultSelected && c.CanApply).Select(c => c.ChangeId).ToList();
        var applyRes = DataFlowSchemaPropagator.Apply(df, plan, safeIds);
        check(applyRes.AppliedCount == safeIds.Count, $"Applied all {safeIds.Count} safe changes");

        // Verify cachedLength in UnknownAttributes updated on Multicast & Sort output updated while preserving sortKeyPosition
        var multiInCol = df.Components.Single(c => c.Name == "Multicast").Inputs[0].InputColumns[0];
        check(multiInCol.Length == 200 && multiInCol.UnknownAttributes.TryGetValue("cachedLength", out var cachedLen) && cachedLen == "200",
            "Multicast inputColumn updates both Length and cachedLength attribute");
        var sortOutCol = df.Components.Single(c => c.Name == "Sort").Outputs[0].OutputColumns[0];
        check(sortOutCol.Length == 200 && sortOutCol.UnknownAttributes.TryGetValue("sortKeyPosition", out var skp) && skp == "1",
            "Sort outputColumn updates length to 200 while preserving sortKeyPosition=1");
    }

    private static void CheckUnionAllMultiInputParityAndWidening(Action<bool, string> check)
    {
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="UnionPkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Union" DTS:DTSID="{22222222-2222-2222-2222-222222222222}" DTS:refId="Package\DFT Union">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT Union\SrcA" name="SrcA" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="10" name="OutA">
                              <outputColumns>
                                <outputColumn id="101" name="Name" lineageId="1001" dataType="wstr" length="200" />
                                <outputColumn id="102" name="Code" lineageId="1002" dataType="wstr" length="50" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="2" refId="Package\DFT Union\SrcB" name="SrcB" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="20" name="OutB">
                              <outputColumns>
                                <outputColumn id="201" name="Name" lineageId="2001" dataType="wstr" length="50" />
                                <outputColumn id="202" name="Code" lineageId="2002" dataType="i4" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="3" refId="Package\DFT Union\Union All" name="Union All" componentClassID="Microsoft.UnionAll">
                          <inputs>
                            <input id="30" name="Union In 1">
                              <inputColumns>
                                <inputColumn id="301" cachedName="Name" dataType="wstr" length="50" lineageId="1001">
                                  <properties><property name="OutputColumnLineageID">#{3001}</property></properties>
                                </inputColumn>
                                <inputColumn id="302" cachedName="Code" dataType="i4" lineageId="1002">
                                  <properties><property name="OutputColumnLineageID">#{3002}</property></properties>
                                </inputColumn>
                              </inputColumns>
                            </input>
                            <input id="31" name="Union In 2">
                              <inputColumns>
                                <inputColumn id="311" cachedName="Name" dataType="wstr" length="50" lineageId="2001">
                                  <properties><property name="OutputColumnLineageID">#{3001}</property></properties>
                                </inputColumn>
                                <inputColumn id="312" cachedName="Code" dataType="i4" lineageId="2002">
                                  <properties><property name="OutputColumnLineageID">#{3002}</property></properties>
                                </inputColumn>
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="32" name="Union Out">
                              <outputColumns>
                                <outputColumn id="321" name="Name" lineageId="3001" dataType="wstr" length="50" />
                                <outputColumn id="322" name="Code" lineageId="3002" dataType="i4" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" startId="10" endId="30" />
                        <path id="p2" startId="20" endId="31" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var df = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT Union")!.DataFlow!;
        var plan = DataFlowSchemaPropagator.Plan(df, "Package\\DFT Union\\SrcA");

        var nameMismatch = plan.Changes.FirstOrDefault(c => c.ChangeKind == SchemaPropagationChangeKinds.UnionAllMismatch && c.ColumnName == "Name");
        check(nameMismatch is not null && nameMismatch.Severity == SchemaPropagationSeverity.Warning && !nameMismatch.DefaultSelected && nameMismatch.CanApply && nameMismatch.AfterType == "wstr(200)",
            "Union All cross-input length mismatch (wstr(200) vs wstr(50)) emits opt-in widening warning to wstr(200)");

        var codeMismatch = plan.Changes.FirstOrDefault(c => c.ChangeKind == SchemaPropagationChangeKinds.UnionAllMismatch && c.ColumnName == "Code");
        check(codeMismatch is not null && codeMismatch.Severity == SchemaPropagationSeverity.Warning && !codeMismatch.CanApply,
            "Union All incompatible type families (wstr vs i4) emits non-applicable review warning");

        // Agreeing multi-input Union All updates output safely
        df.Components.Single(c => c.Name == "SrcB").Outputs[0].OutputColumns[0].Length = 200;
        var agreedPlan = DataFlowSchemaPropagator.Plan(df, "Package\\DFT Union\\SrcA");
        var nameSync = agreedPlan.Changes.FirstOrDefault(c => c.ChangeKind == SchemaPropagationChangeKinds.SyncOutputColumn && c.ColumnName == "Name");
        check(nameSync is not null && nameSync.Severity == SchemaPropagationSeverity.Safe && nameSync.DefaultSelected && nameSync.AfterType == "wstr(200)",
            "Union All agreeing multi-input updates output safely to wstr(200)");
    }

    private static void CheckMergeJoinSortAndKeyParity(Action<bool, string> check)
    {
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="MergePkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Merge" DTS:DTSID="{33333333-3333-3333-3333-333333333333}" DTS:refId="Package\DFT Merge">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT Merge\LeftSrc" name="LeftSrc" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="10" name="LeftOut" isSorted="true">
                              <outputColumns>
                                <outputColumn id="101" name="CustomerId" lineageId="1001" dataType="i8" sortKeyPosition="1" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="2" refId="Package\DFT Merge\RightSrc" name="RightSrc" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="20" name="RightOut" isSorted="false">
                              <outputColumns>
                                <outputColumn id="201" name="CustomerId" lineageId="2001" dataType="i4" sortKeyPosition="1" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="3" refId="Package\DFT Merge\Merge Join" name="Merge Join" componentClassID="Microsoft.MergeJoin">
                          <properties>
                            <property name="NumKeyColumns">1</property>
                          </properties>
                          <inputs>
                            <input id="30" name="Merge Join Left Input">
                              <inputColumns>
                                <inputColumn id="301" cachedName="CustomerId" dataType="i4" lineageId="1001" />
                              </inputColumns>
                            </input>
                            <input id="31" name="Merge Join Right Input">
                              <inputColumns>
                                <inputColumn id="311" cachedName="CustomerId" dataType="i4" lineageId="2001" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="32" name="Merge Join Output">
                              <outputColumns>
                                <outputColumn id="321" name="CustomerId" lineageId="3001" dataType="i4">
                                  <properties><property name="InputColumnID">301</property></properties>
                                </outputColumn>
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" startId="10" endId="30" />
                        <path id="p2" startId="20" endId="31" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var df = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT Merge")!.DataFlow!;
        var plan = DataFlowSchemaPropagator.Plan(df, "Package\\DFT Merge\\LeftSrc");

        check(plan.Changes.Any(c => c.ChangeKind == SchemaPropagationChangeKinds.MergeJoinSortWarning && c.Summary.Contains("IsSorted=true", StringComparison.Ordinal)),
            "Merge Join flags upstream output missing IsSorted=true");
        check(plan.Changes.Any(c => c.ChangeKind == SchemaPropagationChangeKinds.MergeJoinSortWarning && c.Summary.Contains("type mismatch", StringComparison.Ordinal) && c.BeforeType == "i8" && c.AfterType == "i4"),
            "Merge Join flags Left (i8) vs Right (i4) join-key type parity mismatch");
        check(plan.Changes.Any(c => c.ComponentName == "Merge Join" && c.ChangeKind == SchemaPropagationChangeKinds.SyncOutputColumn && c.AfterType == "i8"),
            "Merge Join propagates async output column linked via InputColumnID");

        // SortKeyPosition direction mismatch (1 vs -1)
        df.Components.Single(c => c.Name == "RightSrc").Outputs[0].UnknownAttributes["isSorted"] = "true";
        df.Components.Single(c => c.Name == "RightSrc").Outputs[0].OutputColumns[0].UnknownAttributes["sortKeyPosition"] = "-1";
        var dirPlan = DataFlowSchemaPropagator.Plan(df, "Package\\DFT Merge\\LeftSrc");
        check(dirPlan.Changes.Any(c => c.ChangeKind == SchemaPropagationChangeKinds.MergeJoinSortWarning && c.Summary.Contains("sort direction mismatch", StringComparison.Ordinal)),
            "Merge Join flags SortKeyPosition direction mismatch (1 vs -1)");
    }

    private static void CheckAggregatePivotUnpivotHandling(Action<bool, string> check)
    {
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="AggPivotPkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Agg" DTS:DTSID="{44444444-4444-4444-4444-444444444444}" DTS:refId="Package\DFT Agg">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT Agg\Src" name="Src" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="10" name="Out">
                              <outputColumns>
                                <outputColumn id="101" name="Region" lineageId="1001" dataType="wstr" length="120" />
                                <outputColumn id="102" name="Amount" lineageId="1002" dataType="wstr" length="20" />
                                <outputColumn id="103" name="Qty" lineageId="1003" dataType="i8" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="2" refId="Package\DFT Agg\Aggregate" name="Aggregate" componentClassID="Microsoft.Aggregate">
                          <inputs>
                            <input id="20" name="In">
                              <inputColumns>
                                <inputColumn id="201" cachedName="Region" dataType="wstr" length="50" lineageId="1001" />
                                <inputColumn id="202" cachedName="Amount" dataType="numeric" precision="10" scale="2" lineageId="1002" />
                                <inputColumn id="203" cachedName="Qty" dataType="i4" lineageId="1003" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="21" name="Out">
                              <outputColumns>
                                <outputColumn id="211" name="Region" lineageId="2001" dataType="wstr" length="50">
                                  <properties>
                                    <property name="AggregationColumnId">#{1001}</property>
                                    <property name="AggregationType">0</property>
                                  </properties>
                                </outputColumn>
                                <outputColumn id="212" name="SumAmount" lineageId="2002" dataType="numeric" precision="18" scale="2">
                                  <properties>
                                    <property name="AggregationColumnId">#{1002}</property>
                                    <property name="AggregationType">4</property>
                                  </properties>
                                </outputColumn>
                                <outputColumn id="213" name="SumQty" lineageId="2003" dataType="i4">
                                  <properties>
                                    <property name="AggregationColumnId">#{1003}</property>
                                    <property name="AggregationType">4</property>
                                  </properties>
                                </outputColumn>
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="3" refId="Package\DFT Agg\Pivot" name="Pivot" componentClassID="Microsoft.Pivot">
                          <inputs>
                            <input id="30" name="In">
                              <inputColumns>
                                <inputColumn id="301" cachedName="Region" dataType="wstr" length="50" lineageId="2001" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="31" name="Out">
                              <outputColumns>
                                <outputColumn id="311" name="PivotedRegion" lineageId="3001" dataType="wstr" length="50">
                                  <properties><property name="SourceColumn">#{2001}</property></properties>
                                </outputColumn>
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" startId="10" endId="20" />
                        <path id="p2" startId="21" endId="30" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var df = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT Agg")!.DataFlow!;
        var plan = DataFlowSchemaPropagator.Plan(df, "Package\\DFT Agg\\Src");

        check(plan.Changes.Any(c => c.ComponentName == "Aggregate" && c.ColumnName == "Region" && c.Severity == SchemaPropagationSeverity.Safe && c.AfterType == "wstr(120)"),
            "Aggregate GroupBy safely tracks widened Region wstr(120)");
        check(plan.Changes.Any(c => c.ComponentName == "Aggregate" && c.ColumnName == "SumAmount" && c.ChangeKind == SchemaPropagationChangeKinds.AggregateTypeUpdate && !c.CanApply),
            "Aggregate SUM flags non-numeric source type wstr");
        check(plan.Changes.Any(c => c.ComponentName == "Aggregate" && c.ColumnName == "SumQty" && c.ChangeKind == SchemaPropagationChangeKinds.AggregateTypeUpdate && c.CanApply && c.AfterType == "i8"),
            "Aggregate SUM offers opt-in numeric promotion to i8");
        check(plan.Changes.Any(c => c.ComponentName == "Pivot" && c.ColumnName == "PivotedRegion" && c.AfterType == "wstr(120)"),
            "Pivot follows SourceColumn downstream from Aggregate GroupBy to wstr(120)");

        // Unpivot DestinationColumn multi-input parity & propagation
        var unpivotXml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="UnpivotPkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Unpivot" DTS:DTSID="{44444444-5555-4444-4444-444444444444}" DTS:refId="Package\DFT Unpivot">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT Unpivot\Src" name="Src" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="10" name="Out">
                              <outputColumns>
                                <outputColumn id="101" name="Q1" lineageId="1001" dataType="wstr" length="80" />
                                <outputColumn id="102" name="Q2" lineageId="1002" dataType="wstr" length="40" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="2" refId="Package\DFT Unpivot\Unpivot" name="Unpivot" componentClassID="Microsoft.UnPivot">
                          <inputs>
                            <input id="20" name="In">
                              <inputColumns>
                                <inputColumn id="201" cachedName="Q1" dataType="wstr" length="40" lineageId="1001">
                                  <properties><property name="DestinationColumn">#{2001}</property></properties>
                                </inputColumn>
                                <inputColumn id="202" cachedName="Q2" dataType="wstr" length="40" lineageId="1002">
                                  <properties><property name="DestinationColumn">#{2001}</property></properties>
                                </inputColumn>
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="21" name="Out">
                              <outputColumns>
                                <outputColumn id="211" name="QuarterVal" lineageId="2001" dataType="wstr" length="40" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                      </components>
                      <paths><path id="p1" startId="10" endId="20" /></paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;
        var uPkg = DtsxSerializer.Parse(unpivotXml);
        var uDf = DataFlowPipelineEditor.FindDataFlowTask(uPkg, "Package\\DFT Unpivot")!.DataFlow!;
        var uPlan = DataFlowSchemaPropagator.Plan(uDf, "Package\\DFT Unpivot\\Src");
        check(uPlan.Changes.Any(c => c.ComponentName == "Unpivot" && c.ColumnName == "QuarterVal" && c.AfterType == "wstr(80)" && c.CanApply),
            "Unpivot flags mismatched DestinationColumn sources and offers opt-in widening to wstr(80)");
    }

    private static void CheckDataConversionPreservesTargetAndFlagsInvalidOrNarrowing(Action<bool, string> check)
    {
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="DcPkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT DC" DTS:DTSID="{55555555-5555-5555-5555-555555555555}" DTS:refId="Package\DFT DC">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT DC\Src" name="Src" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="10" name="Out">
                              <outputColumns>
                                <outputColumn id="101" name="FullName" lineageId="1001" dataType="wstr" length="200" />
                                <outputColumn id="102" name="RowGuid" lineageId="1002" dataType="guid" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="2" refId="Package\DFT DC\Data Conv" name="Data Conv" componentClassID="Microsoft.DataConvert">
                          <inputs>
                            <input id="20" name="In">
                              <inputColumns>
                                <inputColumn id="201" cachedName="FullName" dataType="wstr" length="50" lineageId="1001" />
                                <inputColumn id="202" cachedName="RowGuid" dataType="i4" lineageId="1002" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="21" name="Out" synchronousInputId="20">
                              <outputColumns>
                                <outputColumn id="211" name="Copy of FullName" lineageId="2001" dataType="str" length="50" codePage="1252">
                                  <properties><property name="SourceInputColumnLineageID">#{1001}</property></properties>
                                </outputColumn>
                                <outputColumn id="212" name="Copy of RowGuid" lineageId="2002" dataType="i4">
                                  <properties><property name="SourceInputColumnLineageID">#{1002}</property></properties>
                                </outputColumn>
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" startId="10" endId="20" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var df = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT DC")!.DataFlow!;
        var plan = DataFlowSchemaPropagator.Plan(df, "Package\\DFT DC\\Src");

        check(plan.Changes.Any(c => c.ComponentName == "Data Conv" && c.ChangeKind == SchemaPropagationChangeKinds.SyncInputColumn && c.ColumnName == "FullName" && c.DefaultSelected),
            "Data Conversion input cached metadata sync is safe & auto-selected");
        var narrowWarn = plan.Changes.FirstOrDefault(c => c.ComponentName == "Data Conv" && c.ChangeKind == SchemaPropagationChangeKinds.TypeNarrowing && c.ColumnName == "Copy of FullName");
        check(narrowWarn is not null && !narrowWarn.DefaultSelected && narrowWarn.ProposedDataType == "str" && narrowWarn.ProposedLength == 200,
            "Data Conversion preserves explicit target family 'str' while offering opt-in length widening to str(200)");
        var invalidCast = plan.Changes.FirstOrDefault(c => c.ComponentName == "Data Conv" && c.ChangeKind == SchemaPropagationChangeKinds.DataConversionCastWarning && c.ColumnName == "Copy of RowGuid");
        check(invalidCast is not null && !invalidCast.CanApply,
            "Data Conversion flags invalid guid -> i4 cast without overwriting target type");
    }

    private static void CheckLookupJoinParityAndCopyReplaceOutputs(Action<bool, string> check)
    {
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="LkpPkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Lkp" DTS:DTSID="{66666666-6666-6666-6666-666666666666}" DTS:refId="Package\DFT Lkp">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT Lkp\Src" name="Src" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="10" name="Out">
                              <outputColumns>
                                <outputColumn id="101" name="RegionCode" lineageId="1001" dataType="wstr" length="20" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="2" refId="Package\DFT Lkp\Lookup" name="Lookup" componentClassID="Microsoft.Lookup">
                          <inputs>
                            <input id="20" name="Lookup Input">
                              <inputColumns>
                                <inputColumn id="201" cachedName="RegionCode" dataType="i4" lineageId="1001">
                                  <properties><property name="JoinToReferenceColumn">RegionCode</property></properties>
                                </inputColumn>
                              </inputColumns>
                              <externalMetadataColumns>
                                <externalMetadataColumn id="291" name="RegionCode" dataType="i4" />
                              </externalMetadataColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="21" name="Lookup Match Output" synchronousInputId="20">
                              <outputColumns>
                                <outputColumn id="211" name="RegionName" lineageId="2001" dataType="wstr" length="40">
                                  <properties><property name="CopyFromReferenceColumn">RegionName</property></properties>
                                </outputColumn>
                              </outputColumns>
                              <externalMetadataColumns>
                                <externalMetadataColumn id="281" name="RegionName" dataType="wstr" length="120" />
                              </externalMetadataColumns>
                            </output>
                          </outputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" startId="10" endId="20" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var df = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT Lkp")!.DataFlow!;
        var plan = DataFlowSchemaPropagator.Plan(df, "Package\\DFT Lkp\\Src");

        check(plan.Changes.Any(c => c.ChangeKind == SchemaPropagationChangeKinds.LookupMismatch && c.ColumnName == "RegionCode" && !c.DefaultSelected),
            "Lookup flags join-key type parity mismatch (wstr(20) vs reference i4)");
        check(plan.Changes.Any(c => c.ChangeKind == SchemaPropagationChangeKinds.SyncOutputColumn && c.ColumnName == "RegionName" && c.AfterType == "wstr(120)"),
            "Lookup propagates CopyFromReferenceColumn output update (wstr(40) -> wstr(120))");
    }

    private static void CheckScriptComponentRebuildWarning(Action<bool, string> check)
    {
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="ScriptPkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Script" DTS:DTSID="{77777777-7777-7777-7777-777777777777}" DTS:refId="Package\DFT Script">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT Script\Src" name="Src" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="10" name="Out">
                              <outputColumns>
                                <outputColumn id="101" name="Payload" lineageId="1001" dataType="wstr" length="500" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="2" refId="Package\DFT Script\Cleanse Script" name="Cleanse Script" componentClassID="Microsoft.ManagedComponentHost">
                          <properties>
                            <property name="UserComponentTypeName">Microsoft.SqlServer.Dts.Pipeline.ScriptComponentHost</property>
                          </properties>
                          <inputs>
                            <input id="20" name="Input 0">
                              <inputColumns>
                                <inputColumn id="201" cachedName="Payload" dataType="wstr" length="100" lineageId="1001" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="21" name="Output 0" synchronousInputId="20" />
                          </outputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" startId="10" endId="20" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var df = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT Script")!.DataFlow!;
        var plan = DataFlowSchemaPropagator.Plan(df, "Package\\DFT Script\\Src");

        check(plan.Changes.Any(c => c.ComponentName == "Cleanse Script" && c.ChangeKind == SchemaPropagationChangeKinds.SyncInputColumn && c.DefaultSelected),
            "Script Component input cached metadata update is safe & auto-selected");
        check(plan.Changes.Any(c => c.ComponentName == "Cleanse Script" && c.ChangeKind == SchemaPropagationChangeKinds.ScriptRebuildWarning && c.Summary.Contains("BufferWrapper.g.cs", StringComparison.Ordinal) && !c.CanApply),
            "Script Component emits BufferWrapper.g.cs rebuild warning");
    }

    private static void CheckDerivedColumnAndDestinationDriftAndBreakingRemoval(Action<bool, string> check)
    {
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="DriftPkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Drift" DTS:DTSID="{88888888-8888-8888-8888-888888888888}" DTS:refId="Package\DFT Drift">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT Drift\Src" name="Src" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="10" name="Out">
                              <outputColumns>
                                <outputColumn id="101" name="Email" lineageId="1001" dataType="wstr" length="250" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="2" refId="Package\DFT Drift\Derived" name="Derived" componentClassID="Microsoft.DerivedColumn">
                          <inputs>
                            <input id="20" name="In">
                              <inputColumns>
                                <inputColumn id="201" cachedName="Email" dataType="wstr" length="80" lineageId="1001" />
                                <inputColumn id="202" cachedName="DroppedCol" dataType="i4" lineageId="1099" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="21" name="Out" synchronousInputId="20">
                              <outputColumns>
                                <outputColumn id="211" name="EmailLower" lineageId="2001" dataType="wstr" length="80">
                                  <properties>
                                    <property name="Expression">LOWER(#{1001})</property>
                                    <property name="FriendlyExpression">LOWER([Email])</property>
                                  </properties>
                                </outputColumn>
                                <outputColumn id="212" name="BrokenExpr" lineageId="2002" dataType="i4">
                                  <properties>
                                    <property name="Expression">#{1099} + 1</property>
                                    <property name="FriendlyExpression">[DroppedCol] + 1</property>
                                  </properties>
                                </outputColumn>
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="3" refId="Package\DFT Drift\Dest" name="Dest" componentClassID="Microsoft.OLEDBDestination">
                          <inputs>
                            <input id="30" name="In">
                              <inputColumns>
                                <inputColumn id="301" cachedName="Email" dataType="wstr" length="80" lineageId="1001" externalMetadataColumnId="391" />
                              </inputColumns>
                              <externalMetadataColumns>
                                <externalMetadataColumn id="391" name="Email" dataType="wstr" length="100" />
                              </externalMetadataColumns>
                            </input>
                          </inputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" startId="10" endId="20" />
                        <path id="p2" startId="21" endId="30" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var df = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT Drift")!.DataFlow!;
        var prevCols = new List<SchemaColumnSnapshot>
        {
            new("1001", "Email", "wstr", 80, null, null, null),
            new("1099", "DroppedCol", "i4", null, null, null, null),
        };
        var plan = DataFlowSchemaPropagator.Plan(df, "Package\\DFT Drift\\Src", prevCols);

        check(plan.Changes.Any(c => c.ComponentName == "Derived" && c.ChangeKind == SchemaPropagationChangeKinds.DerivedExpressionReview && c.ColumnName == "EmailLower"),
            "Derived Column expression referencing changed lineageId emits opt-in review warning");
        var breakingItems = plan.Changes.Where(c => c.Severity == SchemaPropagationSeverity.Breaking).ToList();
        check(breakingItems.Count >= 2 && breakingItems.All(b => !b.DefaultSelected && !b.CanApply),
            $"Removed lineageId 1099 flags breaking inputColumn and expression ({breakingItems.Count} breaking items, never auto-selected)");
        var destNarrow = plan.Changes.FirstOrDefault(c => c.ComponentName == "Dest" && c.TargetCollection == SchemaPropagationTargetCollections.ExternalMetadataColumn);
        check(destNarrow is not null && destNarrow.ChangeKind == SchemaPropagationChangeKinds.TypeNarrowing && !destNarrow.DefaultSelected && destNarrow.CanApply,
            "Destination ExternalMetadataColumn narrower than incoming wstr(250) -> wstr(100) emits opt-in narrowing warning");

        // Defense-in-depth: even if caller passes breaking ChangeIds to Apply, NEVER delete DroppedCol!
        var allIds = plan.Changes.Select(c => c.ChangeId).ToList();
        var applyRes = DataFlowSchemaPropagator.Apply(df, plan, allIds);
        check(applyRes.SkippedCount >= breakingItems.Count, "Apply refuses and skips all breaking removal items");
        var derivedInCols = df.Components.Single(c => c.Name == "Derived").Inputs[0].InputColumns;
        check(derivedInCols.Any(c => c.LineageId == "1099"), "DroppedCol inputColumn is preserved and NEVER silently deleted");
    }

    private static void CheckCycleDetectedSafety(Action<bool, string> check)
    {
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="CyclePkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Cycle" DTS:DTSID="{99999999-9999-9999-9999-999999999999}" DTS:refId="Package\DFT Cycle">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT Cycle\A" name="A" componentClassID="Microsoft.DerivedColumn">
                          <inputs><input id="10" name="InA"><inputColumns><inputColumn id="100" cachedName="X" dataType="i4" lineageId="1" /></inputColumns></input></inputs>
                          <outputs><output id="11" name="OutA" synchronousInputId="10"><outputColumns><outputColumn id="110" name="X" lineageId="1" dataType="i8" /></outputColumns></output></outputs>
                        </component>
                        <component id="2" refId="Package\DFT Cycle\B" name="B" componentClassID="Microsoft.DerivedColumn">
                          <inputs><input id="20" name="InB"><inputColumns><inputColumn id="200" cachedName="X" dataType="i4" lineageId="1" /></inputColumns></input></inputs>
                          <outputs><output id="21" name="OutB" synchronousInputId="20" /></outputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" startId="11" endId="20" />
                        <path id="p2" startId="21" endId="10" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var df = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT Cycle")!.DataFlow!;
        var plan = DataFlowSchemaPropagator.Plan(df, "Package\\DFT Cycle\\A");

        check(plan.HasCycles, "Cycle in Data Flow detected");
        check(plan.CycleComponentIds.Count == 2, "Both cyclic components reported");
        check(plan.Warnings.Any(w => w.Contains("CYCLE_DETECTED", StringComparison.Ordinal)), "CYCLE_DETECTED warning emitted");
    }

    private static void CheckBoundedChangeIdTruncationAndExpressionPreview(Action<bool, string> check)
    {
        // 1. Long refIds (> 600 chars each) must produce deterministic bounded ChangeId <= 256 chars and Apply cleanly.
        var longCompRef = "Package\\DFT\\" + new string('C', 520);
        var longColRef = longCompRef + ".Inputs[In].Columns[" + new string('X', 520) + "]";
        var longExpr = "UPPER([LongCol]) + \"" + new string('A', 4_000) + "\"";
        var pipeline = new DtsxDataFlowPipeline { Version = "1" };
        pipeline.Components.Add(new DtsxPipelineComponent
        {
            Id = "1",
            RefId = "Package\\DFT\\Src",
            Name = "Src",
            ComponentClassId = "Microsoft.OLEDBSource",
            Outputs =
            {
                new DtsxComponentOutput
                {
                    Id = "10",
                    RefId = "Package\\DFT\\Src.Outputs[Out]",
                    Name = "Out",
                    OutputColumns =
                    {
                        new DtsxPipelineColumn { Id = "101", RefId = "101", Name = "LongCol", LineageId = "1001", DataType = "wstr", Length = 200 },
                    },
                },
            },
        });
        var derivedOutCol = new DtsxPipelineColumn
        {
            Id = "211",
            RefId = longCompRef + ".Outputs[Out].Columns[Computed]",
            Name = "Computed",
            LineageId = "2001",
            DataType = "wstr",
            Length = 200,
        };
        derivedOutCol.UnknownElements.Add(new System.Xml.Linq.XElement("properties",
            new System.Xml.Linq.XElement("property", new System.Xml.Linq.XAttribute("name", "Expression"), $"#{{1001}} + \"{new string('Z', 4_000)}\""),
            new System.Xml.Linq.XElement("property", new System.Xml.Linq.XAttribute("name", "FriendlyExpression"), longExpr)));

        pipeline.Components.Add(new DtsxPipelineComponent
        {
            Id = "2",
            RefId = longCompRef,
            Name = "LongDerived",
            ComponentClassId = "Microsoft.DerivedColumn",
            Inputs =
            {
                new DtsxComponentInput
                {
                    Id = "20",
                    RefId = longCompRef + ".Inputs[In]",
                    Name = "In",
                    InputColumns =
                    {
                        new DtsxPipelineColumn { Id = longColRef, RefId = longColRef, Name = "LongCol", CachedName = "LongCol", LineageId = "1001", DataType = "wstr", Length = 50 },
                    },
                },
            },
            Outputs =
            {
                new DtsxComponentOutput
                {
                    Id = "21",
                    RefId = longCompRef + ".Outputs[Out]",
                    Name = "Out",
                    SynchronousInputId = "20",
                    OutputColumns = { derivedOutCol },
                },
            },
        });
        pipeline.Paths.Add(new DtsxPipelinePath { Id = "p1", RefId = "p1", Name = "P1", StartId = "10", EndId = "20" });

        var plan1 = DataFlowSchemaPropagator.Plan(pipeline, "Package\\DFT\\Src");
        var plan2 = DataFlowSchemaPropagator.Plan(pipeline, "Package\\DFT\\Src");
        check(plan1.Changes.Count == 2, $"Expected 2 changes for long-refId component, got {plan1.Changes.Count}");
        check(plan1.Changes.All(c => c.ChangeId.Length <= 256), "All ChangeIds are strictly <= 256 chars even with >1000-char refIds");
        check(plan1.Changes.Select(c => c.ChangeId).SequenceEqual(plan2.Changes.Select(c => c.ChangeId)),
            "Hashed ChangeIds are 100% deterministic across repeated Plan calls");

        var exprChange = plan1.Changes.Single(c => c.ChangeKind == SchemaPropagationChangeKinds.DerivedExpressionReview);
        check(exprChange.Detail is not null && exprChange.Detail.Length < 400 && exprChange.Detail.Contains("...", StringComparison.Ordinal),
            $"Long expression detail is truncated cleanly (len={exprChange.Detail?.Length})");

        var syncId = plan1.Changes.Single(c => c.ChangeKind == SchemaPropagationChangeKinds.SyncInputColumn).ChangeId;
        var applied = DataFlowSchemaPropagator.Apply(pipeline, plan1, [syncId]);
        check(applied.AppliedCount == 1 && pipeline.Components[1].Inputs[0].InputColumns[0].Length == 200,
            "Apply matches deterministic hashed ChangeId and updates column length");

        // 2. Explicit truncation warning when downstream changes exceed MaxChanges (2048)
        var hugePipeline = new DtsxDataFlowPipeline { Version = "1" };
        var srcOut = new DtsxComponentOutput { Id = "10", RefId = "10", Name = "Out" };
        var dstIn = new DtsxComponentInput { Id = "20", RefId = "20", Name = "In" };
        for (var i = 0; i < 2_100; i++)
        {
            srcOut.OutputColumns.Add(new DtsxPipelineColumn { Id = $"s{i}", RefId = $"s{i}", Name = $"Col{i}", LineageId = $"L{i}", DataType = "wstr", Length = 200 });
            dstIn.InputColumns.Add(new DtsxPipelineColumn { Id = $"d{i}", RefId = $"d{i}", Name = $"Col{i}", CachedName = $"Col{i}", LineageId = $"L{i}", DataType = "wstr", Length = 50 });
        }
        hugePipeline.Components.Add(new DtsxPipelineComponent { Id = "1", RefId = "Src", Name = "Src", ComponentClassId = "Microsoft.OLEDBSource", Outputs = { srcOut } });
        hugePipeline.Components.Add(new DtsxPipelineComponent { Id = "2", RefId = "Dst", Name = "Dst", ComponentClassId = "Microsoft.OLEDBDestination", Inputs = { dstIn } });
        hugePipeline.Paths.Add(new DtsxPipelinePath { Id = "p1", RefId = "p1", Name = "P1", StartId = "10", EndId = "20" });

        var hugePlan = DataFlowSchemaPropagator.Plan(hugePipeline, "Src");
        check(hugePlan.Changes.Count == 2_048, $"Changes capped at 2048 (got {hugePlan.Changes.Count})");
        check(hugePlan.Warnings.Count == 1 && hugePlan.Warnings[0].Contains("truncated at 2048", StringComparison.OrdinalIgnoreCase),
            "Explicit one-time truncation warning emitted when changes exceed MaxChanges");
    }

    private static void CheckSiblingBranchIsolation(Action<bool, string> check)
    {
        // Multicast feeds TWO sibling Derived Column branches:
        // - StaleBranch has stale cached input wstr(50) (needs SyncInputColumn + DerivedExpressionReview)
        // - FreshBranch ALREADY has up-to-date cached input wstr(200) (must emit ZERO changes, regardless of topo order!)
        var xml = """
            <?xml version="1.0"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="SiblingPkg" DTS:refId="Package">
              <DTS:Executables>
                <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Sibling" DTS:DTSID="{AAAABBBB-1111-2222-3333-444455556666}" DTS:refId="Package\DFT Sibling">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component id="1" refId="Package\DFT Sibling\Src" name="Src" componentClassID="Microsoft.OLEDBSource">
                          <outputs>
                            <output id="10" name="Out">
                              <outputColumns>
                                <outputColumn id="101" name="FullName" lineageId="1001" dataType="wstr" length="200" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="2" refId="Package\DFT Sibling\Multicast" name="Multicast" componentClassID="Microsoft.Multicast">
                          <inputs><input id="20" name="In" /></inputs>
                          <outputs>
                            <output id="21" name="Out1" synchronousInputId="20" />
                            <output id="22" name="Out2" synchronousInputId="20" />
                          </outputs>
                        </component>
                        <component id="3" refId="Package\DFT Sibling\StaleBranch" name="StaleBranch" componentClassID="Microsoft.DerivedColumn">
                          <inputs>
                            <input id="30" name="In">
                              <inputColumns>
                                <inputColumn id="301" cachedName="FullName" dataType="wstr" length="50" lineageId="1001" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="31" name="Out" synchronousInputId="30">
                              <outputColumns>
                                <outputColumn id="311" name="UpperStale" lineageId="3001" dataType="wstr" length="50">
                                  <properties>
                                    <property name="Expression">UPPER(#{1001})</property>
                                    <property name="FriendlyExpression">UPPER([FullName])</property>
                                  </properties>
                                </outputColumn>
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component id="4" refId="Package\DFT Sibling\FreshBranch" name="FreshBranch" componentClassID="Microsoft.DerivedColumn">
                          <inputs>
                            <input id="40" name="In">
                              <inputColumns>
                                <inputColumn id="401" cachedName="FullName" dataType="wstr" length="200" lineageId="1001" />
                              </inputColumns>
                            </input>
                          </inputs>
                          <outputs>
                            <output id="41" name="Out" synchronousInputId="40">
                              <outputColumns>
                                <outputColumn id="411" name="UpperFresh" lineageId="4001" dataType="wstr" length="200">
                                  <properties>
                                    <property name="Expression">UPPER(#{1001})</property>
                                    <property name="FriendlyExpression">UPPER([FullName])</property>
                                  </properties>
                                </outputColumn>
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                      </components>
                      <paths>
                        <path id="p1" startId="10" endId="20" />
                        <path id="p2" startId="21" endId="30" />
                        <path id="p3" startId="22" endId="40" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;

        var pkg = DtsxSerializer.Parse(xml);
        var df = DataFlowPipelineEditor.FindDataFlowTask(pkg, "Package\\DFT Sibling")!.DataFlow!;
        var plan = DataFlowSchemaPropagator.Plan(df, "Package\\DFT Sibling\\Src");

        check(plan.Changes.Any(c => c.ComponentName == "StaleBranch" && c.ChangeKind == SchemaPropagationChangeKinds.SyncInputColumn),
            "Stale sibling branch detects cached input drift");
        check(plan.Changes.Any(c => c.ComponentName == "StaleBranch" && c.ChangeKind == SchemaPropagationChangeKinds.DerivedExpressionReview),
            "Stale sibling branch emits local DerivedExpressionReview");
        check(!plan.Changes.Any(c => c.ComponentName == "FreshBranch"),
            "Up-to-date sibling branch is NOT polluted by StaleBranch's local drift");
    }

    private static async Task CheckInMemoryBackendHandlersPreserveUnsavedEditsWithoutDiskWriteAsync(
        Action<bool, string> check,
        JsonSerializerOptions json)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-prop-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var dtsxPath = Path.Combine(tempDir, "Propagate.dtsx");
            var pkgXml = """
                <?xml version="1.0"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="Propagate" DTS:refId="Package">
                  <DTS:Executables>
                    <DTS:Executable DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT Main" DTS:DTSID="{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}" DTS:refId="Package\DFT Main">
                      <DTS:ObjectData>
                        <pipeline version="1">
                          <components>
                            <component id="1" refId="Package\DFT Main\Source" name="Source" componentClassID="Microsoft.OLEDBSource">
                              <outputs>
                                <output id="10" refId="Package\DFT Main\Source.Outputs[Out]" name="Out">
                                  <outputColumns>
                                    <outputColumn id="101" refId="Package\DFT Main\Source.Outputs[Out].Columns[CustomerName]" name="CustomerName" lineageId="1001" dataType="wstr" length="50" />
                                  </outputColumns>
                                </output>
                              </outputs>
                            </component>
                            <component id="2" refId="Package\DFT Main\Dest" name="Dest" componentClassID="Microsoft.OLEDBDestination">
                              <inputs>
                                <input id="20" refId="Package\DFT Main\Dest.Inputs[In]" name="In">
                                  <inputColumns>
                                    <inputColumn id="201" refId="Package\DFT Main\Dest.Inputs[In].Columns[CustomerName]" cachedName="CustomerName" dataType="wstr" length="50" lineageId="1001" externalMetadataColumnId="291" />
                                  </inputColumns>
                                  <externalMetadataColumns>
                                    <externalMetadataColumn id="291" refId="Package\DFT Main\Dest.Inputs[In].ExternalColumns[CustomerName]" name="CustomerName" dataType="wstr" length="50" />
                                  </externalMetadataColumns>
                                </input>
                              </inputs>
                            </component>
                          </components>
                          <paths>
                            <path id="p1" refId="Package\DFT Main.Paths[P1]" name="P1" startId="10" endId="20" />
                          </paths>
                        </pipeline>
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """;
            await File.WriteAllTextAsync(dtsxPath, pkgXml);
            var diskBytesBefore = await File.ReadAllBytesAsync(dtsxPath);

            using var dispatcher = new SsisStudioDispatcher();

            // Simulate unsaved renderer edits: Source CustomerName widened to wstr(200) AND Dest renamed to "Dest Unsaved"
            var unsavedComponents = new List<SsisStudioDataFlowComponentEditDto>
            {
                new(
                    Id: "Package\\DFT Main\\Source",
                    Name: "Source",
                    ComponentClassId: "Microsoft.OLEDBSource",
                    RefId: "Package\\DFT Main\\Source",
                    OutputColumns: [new SsisStudioDataFlowColumnEditDto("CustomerName", "1001", "wstr", 200)]),
                new(
                    Id: "Package\\DFT Main\\Dest",
                    Name: "Dest Unsaved",
                    ComponentClassId: "Microsoft.OLEDBDestination",
                    RefId: "Package\\DFT Main\\Dest"),
            };
            var unsavedPaths = new List<SsisStudioDataFlowPathEditDto>
            {
                new("Package\\DFT Main.Paths[P1]", "10", "20", "Package\\DFT Main.Paths[P1]", "P1"),
            };

            var planRes = (SsisStudioPlanSchemaPropagationResult)await dispatcher.DispatchAsync(
                "ssisStudio.planSchemaPropagation",
                JsonSerializer.SerializeToElement(new SsisStudioPlanSchemaPropagationArgs(
                    RootPath: tempDir,
                    PackagePath: dtsxPath,
                    TaskId: "Package\\DFT Main",
                    RefreshedComponentId: "Package\\DFT Main\\Source",
                    Components: unsavedComponents,
                    Paths: unsavedPaths), json),
                json,
                CancellationToken.None);

            check(planRes.Plan.SafeCount == 1, $"Expected 1 safe input sync, got {planRes.Plan.SafeCount}");
            check(planRes.Plan.WarningCount == 1, $"Expected 1 destination narrowing warning, got {planRes.Plan.WarningCount}");
            check(planRes.Plan.Changes.All(c => c.ComponentName == "Dest Unsaved"),
                "Plan reflects unsaved renamed component 'Dest Unsaved'");

            var diskBytesAfterPlan = await File.ReadAllBytesAsync(dtsxPath);
            check(diskBytesBefore.SequenceEqual(diskBytesAfterPlan),
                "ssisStudio.planSchemaPropagation NEVER writes to disk");

            var safeId = planRes.Plan.Changes.Single(c => c.Severity == "safe").ChangeId;
            var applyRes = (SsisStudioApplySchemaPropagationResult)await dispatcher.DispatchAsync(
                "ssisStudio.applySchemaPropagation",
                JsonSerializer.SerializeToElement(new SsisStudioApplySchemaPropagationArgs(
                    RootPath: tempDir,
                    PackagePath: dtsxPath,
                    TaskId: "Package\\DFT Main",
                    SelectedChangeIds: [safeId],
                    RefreshedComponentId: "Package\\DFT Main\\Source",
                    Components: unsavedComponents,
                    Paths: unsavedPaths), json),
                json,
                CancellationToken.None);

            check(!applyRes.SavedToDisk, "applySchemaPropagation reports SavedToDisk = false");
            check(applyRes.AppliedCount == 1, "applySchemaPropagation applied 1 selected safe change");
            check(applyRes.RemainingPlan.SafeCount == 0 && applyRes.RemainingPlan.WarningCount == 1,
                "RemainingPlan clears applied safe change while preserving opt-in destination warning");
            var destDto = applyRes.DataFlow.Components.Single(c => c.Name == "Dest Unsaved");
            var destInCol = destDto.InputDetails![0].InputColumns![0];
            check(destInCol.Length == 200, $"Updated in-memory DTO has CustomerName length 200 (got {destInCol.Length})");
            check(destDto.InputDetails![0].ExternalMetadataColumns![0].Length == 50,
                "Unselected destination ExternalMetadataColumn remains untouched at length 50");

            var diskBytesAfterApply = await File.ReadAllBytesAsync(dtsxPath);
            check(diskBytesBefore.SequenceEqual(diskBytesAfterApply),
                "ssisStudio.applySchemaPropagation NEVER writes to disk");

            // Negative bound check: oversized SelectedChangeIds rejected
            var tooMany = Enumerable.Range(0, SsisDataFlowLimits.MaxPropagationChanges + 1).Select(i => $"chg-{i}").ToList();
            var rejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.applySchemaPropagation",
                    JsonSerializer.SerializeToElement(new SsisStudioApplySchemaPropagationArgs(
                        RootPath: tempDir,
                        PackagePath: dtsxPath,
                        TaskId: "Package\\DFT Main",
                        SelectedChangeIds: tooMany), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                rejected = true;
            }
            check(rejected, "applySchemaPropagation rejects selectedChangeIds exceeding MaxPropagationChanges");

            // Negative partial-edit checks: components without paths OR paths without components MUST fail with INVALID_PARAMS
            var partialPlanRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.planSchemaPropagation",
                    JsonSerializer.SerializeToElement(new SsisStudioPlanSchemaPropagationArgs(
                        RootPath: tempDir,
                        PackagePath: dtsxPath,
                        TaskId: "Package\\DFT Main",
                        Components: unsavedComponents,
                        Paths: null), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                partialPlanRejected = true;
            }
            check(partialPlanRejected, "planSchemaPropagation rejects components without paths with INVALID_PARAMS");

            var partialApplyRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.applySchemaPropagation",
                    JsonSerializer.SerializeToElement(new SsisStudioApplySchemaPropagationArgs(
                        RootPath: tempDir,
                        PackagePath: dtsxPath,
                        TaskId: "Package\\DFT Main",
                        SelectedChangeIds: [safeId],
                        Components: null,
                        Paths: unsavedPaths), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                partialApplyRejected = true;
            }
            check(partialApplyRejected, "applySchemaPropagation rejects paths without components with INVALID_PARAMS");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }
}
