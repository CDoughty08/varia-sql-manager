using System.Text;
using System.Text.Json;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Diff;

namespace Varia.Backend.Tests;

internal static class SsisSemanticDiffChecks
{
    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-pr7e-diff-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);

        try
        {
            TestLayer1AndCanvasOverlays(check);
            TestConstraintLogicalAnd(check);
            TestNativeIsolationLevel(check);
            TestLayer2RedactionAndLayer3LanguageDetection(check);
            TestQuotedConnectionStringAndVariableExpressionRedaction(check);
            TestLayer4ComponentHintsAndSecurityBounds(check, tempRoot);
            TestOtherFileKindsDtprojParamsConmgrScript(check);
            await TestEncryptedPackageLockedVsUnlockedAsync(check, json, tempRoot);
            await TestDiffBlobStageStoreAndSymmetricStagingAsync(check, json, tempRoot);
        }
        finally
        {
            try
            {
                if (Directory.Exists(tempRoot))
                {
                    Directory.Delete(tempRoot, recursive: true);
                }
            }
            catch
            {
                // Ignore temp cleanup races on Windows.
            }
        }
    }

    private static string BuildSampleDtsx(
        string sqlQuery,
        bool includeOldTask,
        bool includeNewTask,
        string varSecret,
        string connPassword,
        string bqQuery,
        string bqCustomToken,
        string dfColLength = "50")
    {
        var oldTaskXml = includeOldTask
            ? """
              <DTS:Executable DTS:refId="Package\Legacy Archive" DTS:CreationName="Microsoft.FileSystemTask" DTS:DTSID="{11111111-1111-1111-1111-111111111111}" DTS:ExecutableType="Microsoft.FileSystemTask" DTS:ObjectName="Legacy Archive" />
              """
            : string.Empty;

        var newTaskXml = includeNewTask
            ? """
              <DTS:Executable DTS:refId="Package\Publish Metrics" DTS:CreationName="Microsoft.ExecuteSQLTask" DTS:DTSID="{33333333-3333-3333-3333-333333333333}" DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:ObjectName="Publish Metrics">
                <DTS:ObjectData>
                  <SQLTask:SqlTaskData SQLTask:SqlStatementSource="EXEC dbo.usp_PublishMetrics;" xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" />
                </DTS:ObjectData>
              </DTS:Executable>
              """
            : string.Empty;

        return $$"""
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="OrdersEtl" DTS:ProtectionLevel="0">
              <DTS:ConnectionManagers>
                <DTS:ConnectionManager DTS:DTSID="{AAAA0001-0000-0000-0000-000000000001}" DTS:ObjectName="WarehouseDb" DTS:CreationName="OLEDB">
                  <DTS:ObjectData>
                    <DTS:ConnectionManager DTS:ConnectionString="Data Source=SQL-PROD;Initial Catalog=DW;User ID=etl;Password={{connPassword}};Provider=MSOLEDBSQL.1;" />
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
              </DTS:ConnectionManagers>
              <DTS:Variables>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="ApiSecret" DTS:Sensitive="1">
                  <DTS:VariableValue DTS:DataType="8">{{varSecret}}</DTS:VariableValue>
                </DTS:Variable>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="BatchDate" DTS:EvaluateAsExpression="True" DTS:Expression="GETDATE()">
                  <DTS:VariableValue DTS:DataType="8">2026-01-01</DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
              <DTS:Executables>
                <DTS:Executable DTS:refId="Package\Stage Orders" DTS:CreationName="Microsoft.ExecuteSQLTask" DTS:DTSID="{22222222-2222-2222-2222-222222222222}" DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:ObjectName="Stage Orders">
                  <DTS:ObjectData>
                    <SQLTask:SqlTaskData SQLTask:SqlStatementSource="{{System.Security.SecurityElement.Escape(sqlQuery)}}" xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" />
                  </DTS:ObjectData>
                </DTS:Executable>
                <DTS:Executable DTS:refId="Package\Sync BigQuery" DTS:CreationName="Google.BigQuery.QueryTask" DTS:DTSID="{44444444-4444-4444-4444-444444444444}" DTS:ExecutableType="Google.BigQuery.QueryTask" DTS:ObjectName="Sync BigQuery">
                  <DTS:ObjectData>
                    <BigQueryTaskData CustomQuery="{{System.Security.SecurityElement.Escape(bqQuery)}}" CustomToken="{{System.Security.SecurityElement.Escape(bqCustomToken)}}" />
                  </DTS:ObjectData>
                </DTS:Executable>
                <DTS:Executable DTS:refId="Package\Load Orders Flow" DTS:CreationName="Microsoft.Pipeline" DTS:DTSID="{55555555-5555-5555-5555-555555555555}" DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="Load Orders Flow">
                  <DTS:ObjectData>
                    <pipeline version="1">
                      <components>
                        <component refId="Package\Load Orders Flow\Orders Source" componentClassID="Microsoft.OLEDBSource" name="Orders Source">
                          <properties>
                            <property name="SqlCommand">{{System.Security.SecurityElement.Escape(sqlQuery)}}</property>
                            <property name="SecretHeader" state="encrypted">CIPHER_BLOB_{{varSecret}}</property>
                          </properties>
                          <outputs>
                            <output refId="Package\Load Orders Flow\Orders Source.Outputs[OLE DB Source Output]" name="OLE DB Source Output">
                              <outputColumns>
                                <outputColumn name="CustomerName" lineageId="101" dataType="wstr" length="{{dfColLength}}" />
                              </outputColumns>
                            </output>
                          </outputs>
                        </component>
                        <component refId="Package\Load Orders Flow\Orders Dest" componentClassID="Microsoft.OLEDBDestination" name="Orders Dest">
                          <inputs>
                            <input refId="Package\Load Orders Flow\Orders Dest.Inputs[OLE DB Destination Input]" name="OLE DB Destination Input" />
                          </inputs>
                        </component>
                      </components>
                      <paths>
                        <path refId="Package\Load Orders Flow.Paths[Orders]" name="Orders" startId="Package\Load Orders Flow\Orders Source.Outputs[OLE DB Source Output]" endId="Package\Load Orders Flow\Orders Dest.Inputs[OLE DB Destination Input]" />
                      </paths>
                    </pipeline>
                  </DTS:ObjectData>
                </DTS:Executable>
                {{oldTaskXml}}
                {{newTaskXml}}
              </DTS:Executables>
              <DTS:PrecedenceConstraints>
                <DTS:PrecedenceConstraint DTS:DTSID="{99990001-0000-0000-0000-000000000001}" DTS:From="Package\Stage Orders" DTS:To="Package\Load Orders Flow" DTS:Value="0" />
              </DTS:PrecedenceConstraints>
            </DTS:Executable>
            """;
    }

    private static void TestLayer1AndCanvasOverlays(Action<bool, string> check)
    {
        var beforeXml = BuildSampleDtsx(
            sqlQuery: "SELECT OrderId, CustomerName FROM dbo.Orders WHERE Status = 'OPEN'",
            includeOldTask: true,
            includeNewTask: false,
            varSecret: "old-secret-token-AAA",
            connPassword: "OldDbPassword1!",
            bqQuery: "SELECT id FROM `analytics-prod.sales.orders`",
            bqCustomToken: "bq-tok-1",
            dfColLength: "50");

        var afterXml = BuildSampleDtsx(
            sqlQuery: "SELECT OrderId, CustomerName, TotalUsd FROM dbo.Orders WHERE Status IN ('OPEN', 'PENDING')",
            includeOldTask: false,
            includeNewTask: true,
            varSecret: "new-secret-token-BBB",
            connPassword: "NewDbPassword2!",
            bqQuery: "SELECT SAFE_CAST(id AS INT64), region FROM `analytics-prod.sales.orders`",
            bqCustomToken: "bq-tok-2",
            dfColLength: "200");

        var result = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtsx, beforeXml, afterXml, "OrdersEtl.dtsx");

        check(result.FileKind == SemanticDiffFileKinds.Dtsx, "dtsx diff reports fileKind=dtsx");
        check(result.ControlFlowCanvas is not null, "dtsx diff builds ControlFlowCanvas");
        check(result.ControlFlowCanvas!.Overlays.GetValueOrDefault("{33333333-3333-3333-3333-333333333333}") == "added",
            "ControlFlowCanvas marks added task with 'added' overlay");
        check(result.ControlFlowCanvas.Overlays.GetValueOrDefault("{22222222-2222-2222-2222-222222222222}") == "modified",
            "ControlFlowCanvas marks modified Execute SQL task with 'modified' overlay");
        check(result.ControlFlowCanvas.Overlays.GetValueOrDefault("{11111111-1111-1111-1111-111111111111}") == "removed",
            "ControlFlowCanvas preserves removed ghost task with 'removed' overlay");

        check(result.DataFlowCanvases.Count == 1, "dtsx diff includes DataFlowCanvas for modified Data Flow");
        check(result.DataFlowCanvases[0].Overlays.GetValueOrDefault("Package\\Load Orders Flow\\Orders Source") == "modified",
            "DataFlowCanvas marks modified source component with 'modified' overlay");

        var serialized = JsonSerializer.Serialize(result);
        check(!serialized.Contains("old-secret-token-AAA", StringComparison.Ordinal)
            && !serialized.Contains("new-secret-token-BBB", StringComparison.Ordinal),
            "Sensitive='1' variable secrets never leak into semantic diff output");
        check(!serialized.Contains("OldDbPassword1!", StringComparison.Ordinal)
            && !serialized.Contains("NewDbPassword2!", StringComparison.Ordinal),
            "Connection string passwords never leak into semantic diff output");
        check(!serialized.Contains("CIPHER_BLOB_", StringComparison.Ordinal),
            "state='encrypted' property ciphertext never leaks into semantic diff output");
        check(serialized.Contains(SsisSemanticDiffEngine.EncryptedChangedMarker, StringComparison.Ordinal),
            "Changed sensitive values report [Encrypted value changed]");

        var dfCompItem = result.Items.FirstOrDefault(i => i.Category == "dataFlowComponent");
        check(dfCompItem is not null
            && dfCompItem.Properties.Any(p => p.Path.Contains("CustomerName[101]", StringComparison.Ordinal)
                && p.BeforeValue!.Contains("len=50", StringComparison.Ordinal)
                && p.AfterValue!.Contains("len=200", StringComparison.Ordinal)),
            "Layer 1 detects Data Flow lineageId column metadata change (len 50 -> 200)");
    }

    private static void TestNativeIsolationLevel(Action<bool, string> check)
    {
        static string Package(string attributes) => $"""
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="Order">
              <DTS:Executables>
                <DTS:Executable DTS:refId="Package\Load" DTS:ObjectName="Load" DTS:CreationName="STOCK:SEQUENCE" {attributes} />
              </DTS:Executables>
            </DTS:Executable>
            """;
        const string legacy = "DTS:IsolationLevel=\"4096\"";
        const string native = "DTS:ISOLevel=\"16777216\"";
        foreach (var attrs in new[] { legacy, native, native + " " + legacy, legacy + " " + native })
        {
            var expected = attrs == legacy ? "4096" : "16777216";
            var saved = DtsxSerializer.Write(DtsxSerializer.Parse(Package(attrs)));
            var task = DtsxSerializer.Parse(saved).Executables.Single();
            check(task.UnknownAttributes.GetValueOrDefault(SsisNamespaces.Dts + "ISOLevel") == expected
                && !saved.Contains("IsolationLevel", StringComparison.Ordinal), "Save writes only native ISOLevel with native values preferred");
        }
        var diff = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtsx, Package(legacy), Package(native), "Order.dtsx");
        check(diff.Items.Any(item => item.Properties?.Any(p => p.Path == "IsolationLevel" && p.BeforeValue == "4096" && p.AfterValue == "16777216") == true),
            "Changing the native isolation level appears in the task comparison");
    }

    private static void TestConstraintLogicalAnd(Action<bool, string> check)
    {
        static string Package(string attribute, string? second = null, string destination = @"Package\Target") => $$"""
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="Join">
              <DTS:Executables>
                <DTS:Executable DTS:refId="Package\A" DTS:ObjectName="A" />
                <DTS:Executable DTS:refId="Package\B" DTS:ObjectName="B" />
                <DTS:Executable DTS:refId="Package\Target" DTS:DTSID="{00000000-1111-2222-3333-444444444444}" DTS:ObjectName="Target" />
              </DTS:Executables>
              <DTS:PrecedenceConstraints>
                <DTS:PrecedenceConstraint DTS:From="Package\A" DTS:To="Package\Target" {{attribute}} />
                <DTS:PrecedenceConstraint DTS:From="Package\B" DTS:To="{{destination}}" {{second ?? attribute}} />
              </DTS:PrecedenceConstraints>
            </DTS:Executable>
            """;

        foreach (var value in new[] { "False", "0", "True", "1", "-1" })
        {
            var diff = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtsx, Package(""), Package($"DTS:LogicalAnd=\"{value}\""), "Join.dtsx");
            var expectAnd = value is "True" or "1" or "-1";
            var edges = diff.ControlFlowCanvas!.Edges;
            check(edges.Count == 2 && edges.All(edge => edge.LogicalAnd == expectAnd && edge.DiffStatus == (expectAnd ? "modified" : "unchanged")),
                $"Constraint canvas treats omitted LogicalAnd as OR when compared with {value}");
            check(diff.Items.Count == (expectAnd ? 2 : 0) && diff.Items.All(item => item.Category == "constraint"
                && item.Properties is [{ Path: "LogicalAnd", BeforeValue: "False", AfterValue: "True" }]),
                $"Constraint diff reports only a change of join semantics when LogicalAnd becomes {value}");
        }
        const string andJoin = "DTS:LogicalAnd=\"True\"";
        var byId = Package(andJoin, "", "00000000-1111-2222-3333-444444444444");
        var mixed = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtsx, Package(andJoin), byId, "Join.dtsx");
        check(mixed.Items.Count == 0 && mixed.ControlFlowCanvas!.Edges.Count == 2 && mixed.ControlFlowCanvas.Edges.All(edge => edge.LogicalAnd),
            "A later conflicting incoming line leaves the destination's AND condition unchanged in the comparison");
        var changed = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtsx, Package(andJoin), Package("", andJoin), "Join.dtsx");
        check(changed.Items.Count == 2 && changed.ControlFlowCanvas!.Edges.All(edge => !edge.LogicalAnd),
            "Changing just the first incoming line changes both edges to OR in the comparison");
    }

    private static void TestLayer2RedactionAndLayer3LanguageDetection(Action<bool, string> check)
    {
        var sqlLang = SsisSemanticDiffEngine.DetectLanguage("Microsoft.ExecuteSQLTask", "SqlStatementSource", "SELECT 1 FROM dbo.T");
        check(sqlLang == SemanticDiffLanguages.Sql, "Layer 3 detects T-SQL for ExecuteSQLTask");

        var bqLang = SsisSemanticDiffEngine.DetectLanguage("Google.BigQuery.QueryTask", "QueryText", "SELECT SAFE_CAST(x AS INT64) FROM `p.d.t`");
        check(bqLang == SemanticDiffLanguages.GoogleSql, "Layer 3 detects googlesql for BigQuery task");

        var jsonLang = SsisSemanticDiffEngine.DetectLanguage("Custom.RestTask", "Payload", "{\"batch\": 42, \"mode\": \"upsert\"}");
        check(jsonLang == SemanticDiffLanguages.Json, "Layer 3 sniffs JSON payload");

        var csLang = SsisSemanticDiffEngine.DetectLanguage("Custom.Runner", "Body", "using System;\npublic class Main { public void Run() {} }");
        check(csLang == SemanticDiffLanguages.CSharp, "Layer 3 sniffs C# code");

        var psLang = SsisSemanticDiffEngine.DetectLanguage("Custom.ShellTask", "ScriptText", "Write-Host 'Starting ETL'\n$ErrorActionPreference = 'Stop'");
        check(psLang == SemanticDiffLanguages.PowerShell, "Layer 3 sniffs PowerShell script");

        var bqDescLang = SsisSemanticDiffEngine.DetectLanguage("Google.BigQuery.QueryTask", "Description", "Sync daily regional orders to BigQuery mart");
        check(bqDescLang == SemanticDiffLanguages.PlainText, "Layer 3 keeps BigQuery Description as plaintext rather than googlesql");

        // PR 8A: Verify scalar options / expressions <= 120 chars stay IsCodeLike=false while SQL & >120-char / multi-line stay IsCodeLike=true
        var optsBefore = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="OptsPkg">
              <DTS:Executables>
                <DTS:Executable DTS:refId="Package\Stage Orders" DTS:CreationName="Microsoft.ExecuteSQLTask" DTS:DTSID="{22222222-2222-2222-2222-222222222222}" DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:ObjectName="Stage Orders" DTS:DelayValidation="False">
                  <DTS:PropertyExpression DTS:Name="Description">"Batch: " + @[User::BatchDate]</DTS:PropertyExpression>
                  <DTS:ObjectData>
                    <SQLTask:SqlTaskData SQLTask:TimeOut="30" SQLTask:ResultSetType="1" SQLTask:BypassPrepare="False" SQLTask:SqlStatementSource="SELECT COUNT(*) FROM staging.Orders;" xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" />
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;
        var optsAfter = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="OptsPkg">
              <DTS:Executables>
                <DTS:Executable DTS:refId="Package\Stage Orders" DTS:CreationName="Microsoft.ExecuteSQLTask" DTS:DTSID="{22222222-2222-2222-2222-222222222222}" DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:ObjectName="Stage Orders" DTS:DelayValidation="True">
                  <DTS:PropertyExpression DTS:Name="Description">"Batch: " + @[User::BatchDate] + " [Prod]"</DTS:PropertyExpression>
                  <DTS:ObjectData>
                    <SQLTask:SqlTaskData SQLTask:TimeOut="120" SQLTask:ResultSetType="2" SQLTask:BypassPrepare="True" SQLTask:SqlStatementSource="SELECT COUNT(*) AS ReadyRows FROM staging.Orders WHERE IsActive = 1;" xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" />
                  </DTS:ObjectData>
                </DTS:Executable>
              </DTS:Executables>
            </DTS:Executable>
            """;
        var optsDiff = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtsx, optsBefore, optsAfter, "OptsPkg.dtsx");
        var stageItem = optsDiff.Items.FirstOrDefault(i => i.Name == "Stage Orders");
        check(stageItem is not null
            && stageItem.Properties.Any(p => p.Path == "SqlTaskData.TimeOut" && !p.IsCodeLike)
            && stageItem.Properties.Any(p => p.Path == "DelayValidation" && !p.IsCodeLike)
            && stageItem.Properties.Any(p => p.Path == "Expression.Description" && !p.IsCodeLike)
            && stageItem.Properties.Any(p => p.Path == "SqlTaskData.SqlStatementSource" && p.IsCodeLike && p.Language == SemanticDiffLanguages.Sql),
            "PR 8A keeps scalar Execute SQL options & short PropertyExpressions non-code while flagging SqlStatementSource as code-like SQL");
    }

    private static void TestQuotedConnectionStringAndVariableExpressionRedaction(Action<bool, string> check)
    {
        var beforeDtsx = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="RedactionPkg">
              <DTS:ConnectionManagers>
                <DTS:ConnectionManager DTS:DTSID="{C1}" DTS:ObjectName="QuotedConn" DTS:CreationName="OLEDB">
                  <DTS:PropertyExpression DTS:Name="ConnectionString">"Server=sql-a;Password=ExprSecretV1;User Id=sa"</DTS:PropertyExpression>
                  <DTS:ObjectData>
                    <DTS:ConnectionManager DTS:ConnectionString="Server=sql-a;Password=&quot;s3cr;etV1!&quot;;User Password = UserPwdV1;AuthToken = AuthTokV1;Client_Secret = ClientSecV1;PrivateKeyPassword = PrivKeyPwdV1;User Id=sa" />
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
              </DTS:ConnectionManagers>
              <DTS:Variables>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="ConnVar">
                  <DTS:VariableValue DTS:DataType="8">Server=sql-a;Password="var;secret1";AccessKey = AccKeyV1;User Id=etl</DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
              <DTS:PackageParameters>
                <DTS:PackageParameter DTS:ObjectName="ConnParam" DTS:DataType="8" DTS:Sensitive="0">
                  <DTS:Property DTS:Name="ParameterValue">Server=sql-a;SecretKey = PkgParamSecV1;User Id=etl</DTS:Property>
                </DTS:PackageParameter>
              </DTS:PackageParameters>
            </DTS:Executable>
            """;

        var afterDtsx = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="RedactionPkg">
              <DTS:ConnectionManagers>
                <DTS:ConnectionManager DTS:DTSID="{C1}" DTS:ObjectName="QuotedConn" DTS:CreationName="OLEDB">
                  <DTS:PropertyExpression DTS:Name="ConnectionString">"Server=sql-b;Password=ExprSecretV2;User Id=sa"</DTS:PropertyExpression>
                  <DTS:ObjectData>
                    <DTS:ConnectionManager DTS:ConnectionString="Server=sql-b;Password=&quot;s3cr;etV2!&quot;;User Password = UserPwdV2;AuthToken = AuthTokV2;Client_Secret = ClientSecV2;PrivateKeyPassword = PrivKeyPwdV2;User Id=sa" />
                  </DTS:ObjectData>
                </DTS:ConnectionManager>
              </DTS:ConnectionManagers>
              <DTS:Variables>
                <DTS:Variable DTS:Namespace="User" DTS:ObjectName="ConnVar">
                  <DTS:VariableValue DTS:DataType="8">Server=sql-b;Password="var;secret2";AccessKey = AccKeyV2;User Id=etl</DTS:VariableValue>
                </DTS:Variable>
              </DTS:Variables>
              <DTS:PackageParameters>
                <DTS:PackageParameter DTS:ObjectName="ConnParam" DTS:DataType="8" DTS:Sensitive="0">
                  <DTS:Property DTS:Name="ParameterValue">Server=sql-b;SecretKey = PkgParamSecV2;User Id=etl</DTS:Property>
                </DTS:PackageParameter>
              </DTS:PackageParameters>
            </DTS:Executable>
            """;

        var dtsxDiff = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtsx, beforeDtsx, afterDtsx, "RedactionPkg.dtsx");
        var dtsxSerialized = JsonSerializer.Serialize(dtsxDiff);

        var forbiddenDtsxSecrets = new[]
        {
            "s3cr", "etV1", "etV2", "UserPwdV1", "UserPwdV2", "AuthTokV1", "AuthTokV2",
            "ClientSecV1", "ClientSecV2", "PrivKeyPwdV1", "PrivKeyPwdV2",
            "ExprSecretV1", "ExprSecretV2", "var;secret", "secret1", "secret2",
            "AccKeyV1", "AccKeyV2", "PkgParamSecV1", "PkgParamSecV2"
        };
        check(forbiddenDtsxSecrets.All(s => !dtsxSerialized.Contains(s, StringComparison.Ordinal)),
            "Quote-aware connection-string redaction covers quoted semicolons, alternate secret keys, Variables, PackageParameters, and PropertyExpressions");
        check(dtsxSerialized.Contains("Server=sql-b", StringComparison.Ordinal)
            && dtsxSerialized.Contains(SsisSemanticDiffEngine.RedactedValueMarker, StringComparison.Ordinal),
            "Non-secret connection-string fields remain visible alongside [Redacted] markers");

        var beforeParams = """
            <?xml version="1.0" encoding="utf-8"?>
            <SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
              <SSIS:Parameter SSIS:Name="DbConn">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="Sensitive">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Value">Server=sql-a;Password="proj;paramV1";User Id=sa</SSIS:Property>
                </SSIS:Properties>
              </SSIS:Parameter>
            </SSIS:Parameters>
            """;
        var afterParams = """
            <?xml version="1.0" encoding="utf-8"?>
            <SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
              <SSIS:Parameter SSIS:Name="DbConn">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="Sensitive">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Value">Server=sql-b;Password="proj;paramV2";User Id=sa</SSIS:Property>
                </SSIS:Properties>
              </SSIS:Parameter>
            </SSIS:Parameters>
            """;
        var paramsDiff = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Params, beforeParams, afterParams, "Project.params");
        var paramsSerialized = JsonSerializer.Serialize(paramsDiff);
        check(!paramsSerialized.Contains("proj;param", StringComparison.Ordinal)
            && !paramsSerialized.Contains("paramV1", StringComparison.Ordinal)
            && !paramsSerialized.Contains("paramV2", StringComparison.Ordinal)
            && paramsSerialized.Contains(SsisSemanticDiffEngine.RedactedValueMarker, StringComparison.Ordinal),
            "Non-Sensitive Project.params connection-string values are quote-aware redacted");
    }

    private static void TestLayer4ComponentHintsAndSecurityBounds(Action<bool, string> check, string tempRoot)
    {
        var variaDir = Path.Combine(tempRoot, ".varia");
        Directory.CreateDirectory(variaDir);
        var hintsJson = """
            {
              "schemaVersion": 1,
              "components": [
                {
                  "matchPrefix": "Google.BigQuery",
                  "displayName": "BigQuery Query Task",
                  "defaultLanguage": "googlesql",
                  "propertyLanguages": {
                    "CustomQuery": "googlesql"
                  },
                  "extraSensitiveProperties": [
                    "CustomToken"
                  ]
                }
              ]
            }
            """;
        File.WriteAllText(Path.Combine(variaDir, "component-hints.json"), hintsJson);

        var loadedHints = ComponentHintsConfig.LoadForWorkspace(tempRoot);
        check(loadedHints.ConfigLoaded && loadedHints.Rules.Count == 1, "Layer 4 loads .varia/component-hints.json cleanly");

        var beforeXml = BuildSampleDtsx("SELECT 1", false, false, "sec1", "pw1", "SELECT 1 FROM `p.d.t`", "super-secret-bq-1");
        var afterXml = BuildSampleDtsx("SELECT 1", false, false, "sec1", "pw1", "SELECT 2 FROM `p.d.t`", "super-secret-bq-2");

        var diff = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtsx, beforeXml, afterXml, "OrdersEtl.dtsx", hints: loadedHints);
        check(diff.HintsLoaded, "Semantic diff marks HintsLoaded=true when component-hints.json is present");

        var bqItem = diff.Items.FirstOrDefault(i => i.Name == "Sync BigQuery");
        check(bqItem is not null && bqItem.ObjectType == "BigQuery Query Task",
            "Layer 4 applies displayName from component-hints.json");
        check(bqItem!.Properties.Any(p => p.Path.Contains("CustomQuery", StringComparison.Ordinal) && p.Language == SemanticDiffLanguages.GoogleSql),
            "Layer 4 sets googlesql language for BigQuery CustomQuery property");
        check(SsisSemanticDiffEngine.DetectLanguage("Google.BigQuery.QueryTask", "WriteDisposition", "WRITE_TRUNCATE", loadedHints) == SemanticDiffLanguages.PlainText
            && SsisSemanticDiffEngine.DetectLanguage("Google.BigQuery.QueryTask", "TimeoutSeconds", "180", loadedHints) == SemanticDiffLanguages.PlainText
            && SsisSemanticDiffEngine.DetectLanguage("Google.BigQuery.QueryTask", "UseLegacySql", "False", loadedHints) == SemanticDiffLanguages.PlainText,
            "Layer 4 defaultLanguage keeps scalar BigQuery options as plaintext rather than code-like googlesql");

        var serialized = JsonSerializer.Serialize(diff);
        check(!serialized.Contains("super-secret-bq-1", StringComparison.Ordinal)
            && !serialized.Contains("super-secret-bq-2", StringComparison.Ordinal),
            "Layer 4 extraSensitiveProperties unconditionally redacts CustomToken");
        check(bqItem.Properties.Any(p => p.Path.Contains("CustomToken", StringComparison.Ordinal) && p.IsSensitive),
            "Layer 4 marks CustomToken property as IsSensitive=true");

        // Security checks: reject regex keys (zero ReDoS)
        var regexRejected = false;
        try
        {
            ComponentHintsConfig.Parse("""{"schemaVersion":1,"components":[{"matchRegex":"(a+)+$"}]}""");
        }
        catch (SsisCoreException ex)
        {
            regexRejected = ex.Code == SsisErrorCodes.InvalidFormat;
        }
        check(regexRejected, "Layer 4 refuses regex matching keys (zero ReDoS)");

        // Security checks: reject > 64 KiB file BEFORE full parse
        var hugePath = Path.Combine(variaDir, "huge-hints.json");
        File.WriteAllText(hugePath, new string(' ', (int)ComponentHintsConfig.MaxHintsBytes + 128));
        var hugeRejected = false;
        try
        {
            ComponentHintsConfig.LoadFromFile(tempRoot, ".varia/huge-hints.json");
        }
        catch (SsisCoreException ex)
        {
            hugeRejected = ex.Code == "TOO_LARGE";
        }
        check(hugeRejected, "Layer 4 rejects component-hints.json exceeding 64 KiB");

        // Security checks: reject MaxDepth > 16
        var deepJson = new string('{', 20).Replace("{", "{\"a\":") + "1" + new string('}', 20);
        var depthRejected = false;
        try
        {
            ComponentHintsConfig.Parse(deepJson);
        }
        catch (SsisCoreException ex)
        {
            depthRejected = ex.Code == SsisErrorCodes.InvalidFormat;
        }
        check(depthRejected, "Layer 4 rejects component-hints.json exceeding MaxDepth=16");

        // Security checks: reject > 128 rules
        var tooManyRules = "{\"schemaVersion\":1,\"components\":["
            + string.Join(",", Enumerable.Range(0, 129).Select(i => $"{{\"matchExact\":\"Comp{i}\"}}"))
            + "]}";
        var ruleCapRejected = false;
        try
        {
            ComponentHintsConfig.Parse(tooManyRules);
        }
        catch (SsisCoreException ex)
        {
            ruleCapRejected = ex.Code == SsisErrorCodes.InvalidFormat;
        }
        check(ruleCapRejected, "Layer 4 rejects component-hints.json exceeding 128 rules");
    }

    private static void TestOtherFileKindsDtprojParamsConmgrScript(Action<bool, string> check)
    {
        // 1. .dtproj
        var dtprojBefore = """
            <Project><DeploymentModel>Project</DeploymentModel><TargetServerVersion>SQLServer2019</TargetServerVersion><Packages><Package Name="Load.dtsx" /></Packages></Project>
            """;
        var dtprojAfter = """
            <Project><DeploymentModel>Project</DeploymentModel><TargetServerVersion>SQLServer2025</TargetServerVersion><Packages><Package Name="Load.dtsx" /><Package Name="Stage.dtsx" /></Packages></Project>
            """;
        var dtprojDiff = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Dtproj, dtprojBefore, dtprojAfter, "Etl.dtproj");
        check(dtprojDiff.AddedCount == 1 && dtprojDiff.ModifiedCount == 1,
            ".dtproj diff detects TargetServerVersion update and added Stage.dtsx");

        // 2. Project.params (sensitive redaction!)
        var paramsBefore = """
            <SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
              <SSIS:Parameter SSIS:Name="ApiKey">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="DataType">18</SSIS:Property>
                  <SSIS:Property SSIS:Name="Sensitive">1</SSIS:Property>
                  <SSIS:Property SSIS:Name="Value">PLAIN_SECRET_OLD</SSIS:Property>
                </SSIS:Properties>
              </SSIS:Parameter>
              <SSIS:Parameter SSIS:Name="BatchSize">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="DataType">9</SSIS:Property>
                  <SSIS:Property SSIS:Name="Sensitive">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Value">1000</SSIS:Property>
                </SSIS:Properties>
              </SSIS:Parameter>
            </SSIS:Parameters>
            """;
        var paramsAfter = paramsBefore.Replace("PLAIN_SECRET_OLD", "PLAIN_SECRET_NEW").Replace(">1000<", ">5000<");
        var paramsDiff = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Params, paramsBefore, paramsAfter, "Project.params");
        var paramsJson = JsonSerializer.Serialize(paramsDiff);
        check(paramsDiff.ModifiedCount == 2, "Project.params diff detects both sensitive and non-sensitive parameter changes");
        check(!paramsJson.Contains("PLAIN_SECRET_OLD", StringComparison.Ordinal) && !paramsJson.Contains("PLAIN_SECRET_NEW", StringComparison.Ordinal),
            "Project.params diff never leaks Sensitive=1 plaintext values");

        // 3. .conmgr (connection string secret redaction)
        var conmgrBefore = """
            <DTS:ConnectionManager xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="Warehouse" DTS:CreationName="OLEDB">
              <DTS:ObjectData>
                <DTS:ConnectionManager DTS:ConnectionString="Data Source=SQL-01;Initial Catalog=DW;User ID=sa;Password=TopSecretOld!;" />
              </DTS:ObjectData>
            </DTS:ConnectionManager>
            """;
        var conmgrAfter = conmgrBefore.Replace("TopSecretOld!", "TopSecretNew!");
        var conmgrDiff = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Conmgr, conmgrBefore, conmgrAfter, "Warehouse.conmgr");
        var conmgrJson = JsonSerializer.Serialize(conmgrDiff);
        check(conmgrDiff.ModifiedCount == 1, ".conmgr diff detects password-only change via SHA-256 hash");
        check(!conmgrJson.Contains("TopSecretOld!", StringComparison.Ordinal) && !conmgrJson.Contains("TopSecretNew!", StringComparison.Ordinal),
            ".conmgr diff never leaks connection string passwords");

        // 4. .cs script (direct code diff without XML parsing!)
        var csBefore = "using System;\npublic class ScriptMain\n{\n    public void Main() { var x = 1; }\n}\n";
        var csAfter = "using System;\npublic class ScriptMain\n{\n    public void Main() { var x = 2; var y = 3; }\n}\n";
        var csDiff = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Script, csBefore, csAfter, "scripts/Pkg/Task/ScriptMain.cs");
        check(csDiff.FileKind == SemanticDiffFileKinds.Script && csDiff.CodeDocument is not null
            && csDiff.CodeDocument.Language == SemanticDiffLanguages.CSharp
            && csDiff.CodeDocument.AddedLines == 1 && csDiff.CodeDocument.RemovedLines == 1,
            ".cs script diff routes directly to CodeDocument with csharp language and line deltas");

        // 5. Added & Removed files
        var addedDiff = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Script, null, csAfter, "NewScript.cs");
        var removedDiff = SsisSemanticDiffEngine.Compare(SemanticDiffFileKinds.Script, csBefore, null, "OldScript.cs");
        check(addedDiff.FileStatus == SemanticDiffChangeKinds.Added && addedDiff.AddedCount == 1,
            "Added file (before=null) reports fileStatus=added");
        check(removedDiff.FileStatus == SemanticDiffChangeKinds.Removed && removedDiff.RemovedCount == 1,
            "Removed file (after=null) reports fileStatus=removed");
    }

    private static async Task TestEncryptedPackageLockedVsUnlockedAsync(
        Action<bool, string> check,
        JsonSerializerOptions json,
        string tempRoot)
    {
        var plainBefore = BuildSampleDtsx("SELECT 1 AS V", false, false, "enc-secret-1", "enc-pw-1", "SELECT 1", "tok1");
        var plainAfter = BuildSampleDtsx("SELECT 2 AS V", false, false, "enc-secret-2", "enc-pw-1", "SELECT 1", "tok1");

        var crypto = SsisPasswordCryptoProvider.Instance;
        var encBefore = crypto.EncryptPackageXml(plainBefore, "SsisPass!2026", SsisProtectionLevel.EncryptAllWithPassword);
        var encAfter = crypto.EncryptPackageXml(plainAfter, "SsisPass!2026", SsisProtectionLevel.EncryptAllWithPassword);

        using var dispatcher = new SsisStudioDispatcher();
        var sessionId = dispatcher.State.CreateOrGetSession("sess-enc-diff");

        // 1. Locked (no cached password) -> structured ENCRYPTED_PACKAGE_LOCKED
        var lockedArgs = JsonSerializer.SerializeToElement(new SsisStudioSemanticDiffArgs(
            FileKind: SemanticDiffFileKinds.Dtsx,
            Before: new SsisStudioDiffSideDto("inline", InlineText: encBefore),
            After: new SsisStudioDiffSideDto("inline", InlineText: encAfter),
            SolutionSessionId: sessionId,
            RootPath: tempRoot,
            ProjectKey: "proj-enc",
            RelativePath: "Encrypted.dtsx"), json);

        var lockedObj = (SsisStudioSemanticDiffResult)await dispatcher.DispatchAsync("ssisStudio.diff.semantic", lockedArgs, json, CancellationToken.None);
        check(lockedObj.Locked && lockedObj.LockedCode == "ENCRYPTED_PACKAGE_LOCKED",
            "EncryptAllWithPassword returns structured ENCRYPTED_PACKAGE_LOCKED when project is locked");

        // 2. Unlocked -> decrypts in memory, diffs logical graph, redacts inner sensitive values!
        dispatcher.State.SetProjectPassword(sessionId, "proj-enc", "SsisPass!2026");
        var unlockedObj = (SsisStudioSemanticDiffResult)await dispatcher.DispatchAsync("ssisStudio.diff.semantic", lockedArgs, json, CancellationToken.None);
        var unlockedJson = JsonSerializer.Serialize(unlockedObj, json);
        check(!unlockedObj.Locked && unlockedObj.WasEncrypted && unlockedObj.ModifiedCount >= 2,
            "EncryptAllWithPassword decrypts in memory and diffs logical graph once project is unlocked");
        check(!unlockedJson.Contains("enc-secret-1", StringComparison.Ordinal)
            && !unlockedJson.Contains("enc-secret-2", StringComparison.Ordinal)
            && !unlockedJson.Contains("enc-pw-1", StringComparison.Ordinal),
            "Unlocked EncryptAllWithPassword diff unconditionally redacts all inner sensitive values");
    }

    private static async Task TestDiffBlobStageStoreAndSymmetricStagingAsync(
        Action<bool, string> check,
        JsonSerializerOptions json,
        string tempRoot)
    {
        // Unit tests for DiffBlobStageStore caps & ZeroMemory on consume / abort / CloseSession / Dispose
        using (var state = new SsisStudioWorkspaceState())
        {
            var store = state.DiffBlobs;

            // Reject > 32 MiB per blob
            var tooLargeRejected = false;
            try
            {
                store.Begin("s1", SsisStudioWorkspaceState.DiffBlobStageStore.MaxBlobBytes + 1, 17);
            }
            catch (RequestException ex)
            {
                tooLargeRejected = ex.Code == "TOO_LARGE";
            }
            check(tooLargeRejected, "DiffBlobStageStore enforces 32 MiB per-blob cap");

            // Reject > 2 MiB chunk and zero input buffer
            var st1 = store.Begin("s1", 3 * 1024 * 1024, 2);
            var oversizeChunk = new byte[SsisStudioWorkspaceState.DiffBlobStageStore.MaxChunkBytes + 1];
            Array.Fill(oversizeChunk, (byte)0x5A);
            var chunkCapRejected = false;
            try
            {
                store.AddChunk("s1", st1, 0, oversizeChunk);
            }
            catch (RequestException ex)
            {
                chunkCapRejected = ex.Code == "TOO_LARGE";
            }
            check(chunkCapRejected && oversizeChunk.All(static b => b == 0),
                "DiffBlobStageStore rejects > 2 MiB chunk and zeroes the rejected buffer");

            // Abort zeroes stored chunks
            var chunkData = Encoding.UTF8.GetBytes("TOP_SECRET_ABORT_DATA");
            store.AddChunk("s1", st1, 0, chunkData);
            var peeked = store.PeekChunkForTest(st1, 0);
            check(store.Abort("s1", st1) && peeked is not null && peeked.All(static b => b == 0) && store.ReservedBytes == 0,
                "DiffBlobStageStore.Abort zeroes chunk memory and releases reservation");

            // CloseSession zeroes session's staged blobs
            var s2 = state.CreateOrGetSession("sess-close-zero");
            var st2 = store.Begin(s2, 16, 1);
            var s2Chunk = Encoding.UTF8.GetBytes("SESSION_SECRET!!");
            store.AddChunk(s2, st2, 0, s2Chunk);
            state.CloseSession(s2);
            check(s2Chunk.All(static b => b == 0) && store.Count == 0 && store.ReservedBytes == 0,
                "SsisStudioWorkspaceState.CloseSession zeroes all staged diff blobs for that session");

            // Dispose zeroes remaining blobs
            var st3 = store.Begin("s3", 16, 1);
            var s3Chunk = Encoding.UTF8.GetBytes("DISPOSE_SECRET!!");
            store.AddChunk("s3", st3, 0, s3Chunk);
            state.Dispose();
            check(s3Chunk.All(static b => b == 0),
                "SsisStudioWorkspaceState.Dispose zeroes all remaining staged diff blobs");
        }

        // End-to-end symmetric beforeStageId + afterStageId staging through SsisStudioDispatcher
        using var dispatcher = new SsisStudioDispatcher();
        var sessionId = dispatcher.State.CreateOrGetSession("sess-sym-stage");
        var beforeXml = BuildSampleDtsx("SELECT 1", false, false, "secA", "pwA", "SELECT 1", "t1");
        var afterXml = BuildSampleDtsx("SELECT 999", false, true, "secA", "pwA", "SELECT 1", "t1");

        var beforeBytes = Encoding.UTF8.GetBytes(beforeXml);
        var afterBytes = Encoding.UTF8.GetBytes(afterXml);

        async Task<string> StageBytesAsync(byte[] payload)
        {
            var half = Math.Max(1, payload.Length / 2);
            var beginRes = (SsisStudioDiffStageBeginResult)await dispatcher.DispatchAsync(
                "ssisStudio.diff.stageBegin",
                JsonSerializer.SerializeToElement(new SsisStudioDiffStageBeginArgs(sessionId, payload.Length, 2), json),
                json,
                CancellationToken.None);

            await dispatcher.DispatchAsync(
                "ssisStudio.diff.stageChunk",
                JsonSerializer.SerializeToElement(new SsisStudioDiffStageChunkArgs(sessionId, beginRes.StageId, 0, Convert.ToBase64String(payload, 0, half)), json),
                json,
                CancellationToken.None);
            await dispatcher.DispatchAsync(
                "ssisStudio.diff.stageChunk",
                JsonSerializer.SerializeToElement(new SsisStudioDiffStageChunkArgs(sessionId, beginRes.StageId, 1, Convert.ToBase64String(payload, half, payload.Length - half)), json),
                json,
                CancellationToken.None);
            return beginRes.StageId;
        }

        var beforeStageId = await StageBytesAsync(beforeBytes);
        var afterStageId = await StageBytesAsync(afterBytes);
        check(dispatcher.State.DiffBlobs.Count == 2, "Symmetric staging holds both beforeStageId and afterStageId in memory");

        var diffResult = (SsisStudioSemanticDiffResult)await dispatcher.DispatchAsync(
            "ssisStudio.diff.semantic",
            JsonSerializer.SerializeToElement(new SsisStudioSemanticDiffArgs(
                FileKind: SemanticDiffFileKinds.Dtsx,
                Before: new SsisStudioDiffSideDto("staged", StageId: beforeStageId),
                After: new SsisStudioDiffSideDto("staged", StageId: afterStageId),
                SolutionSessionId: sessionId,
                RootPath: tempRoot,
                RelativePath: "OrdersEtl.dtsx"), json),
            json,
            CancellationToken.None);

        check(diffResult.AddedCount >= 1 && diffResult.ModifiedCount >= 1 && dispatcher.State.DiffBlobs.Count == 0 && dispatcher.State.DiffBlobs.ReservedBytes == 0,
            "Symmetric staged beforeStageId + afterStageId diff succeeds and zeroes/consumes both staged blobs");

        // Enforce 1.5 MiB combined inline payload budget
        var oversizedInlineRejected = false;
        try
        {
            var bigChunk = new string('A', 900_000);
            await dispatcher.DispatchAsync(
                "ssisStudio.diff.semantic",
                JsonSerializer.SerializeToElement(new SsisStudioSemanticDiffArgs(
                    FileKind: SemanticDiffFileKinds.Script,
                    Before: new SsisStudioDiffSideDto("inline", InlineText: bigChunk),
                    After: new SsisStudioDiffSideDto("inline", InlineText: bigChunk),
                    SolutionSessionId: sessionId,
                    RelativePath: "Big.cs"), json),
                json,
                CancellationToken.None);
        }
        catch (RequestException ex)
        {
            oversizedInlineRejected = ex.Code == "TOO_LARGE";
        }
        check(oversizedInlineRejected, "ssisStudio.diff.semantic enforces 1.5 MiB combined inline payload cap");
    }
}
