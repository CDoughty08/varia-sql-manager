using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Search;

namespace Varia.Backend.Tests;

internal static class SsisSolutionSearchChecks
{
    public const string Argument = "--ssis-solution-search";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var reference = new SsisSemanticSymbolRef(SsisSymbolKinds.Variable, "User", "Total", "User::Total",
            SsisReferenceKinds.VariableBinding, -1, 0);
        SsisIndexedEntry TaskEntry(string text, int offset) => new(SsisSearchCategories.Components, "project", "Project",
            "test.dtsx", "test", "controlFlow", text, null, null, "Count Customers", text, text,
            null, null, null, null, [reference with { Offset = offset, Length = offset < 0 ? 0 : 11 }]);
        var snapshot = new SsisSolutionSearchSnapshot("test",
            [TaskEntry("Count Customers", -1), TaskEntry("Count Customers   User::Total", 0), TaskEntry("Count User::Total", -1)],
            [], 1, false, DateTimeOffset.UtcNow);
        var hits = SsisSolutionSearchEngine.FindAllReferences(snapshot, new("User::Total", SsisSymbolKinds.Variable)).Matches;
        check(hits.Count == 3 && hits.All(x => x.Snippet.Substring(x.MatchStart, x.MatchLength)
            == (x.Snippet == "Count Customers" ? "" : "User::Total")),
            "UI-676 stale or absent offsets never highlight unrelated task text");
        var repeated = TaskEntry("User::Total + User::Total", 14) with { Category = SsisSearchCategories.Scripts };
        var exact = SsisSolutionSearchEngine.FindAllReferences(new("test", [repeated], [], 1, false, DateTimeOffset.UtcNow),
            new("User::Total", SsisSymbolKinds.Variable)).Matches;
        check(exact is [{ MatchStart: 14, MatchLength: 11 }], "UI-676 keeps the indexed occurrence of a repeated name");

        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-ssis-search-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);
        try
        {
            await RunCoreAndSecurityChecksAsync(check, json, tempRoot).ConfigureAwait(false);
            RunBoundsAndReDoSChecks(check);
            await RunEncryptedUnlockAndRedactionChecksAsync(check, tempRoot).ConfigureAwait(false);
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { /* best-effort cleanup */ }
        }
    }

    private static async Task RunCoreAndSecurityChecksAsync(
        Action<bool, string> check,
        JsonSerializerOptions json,
        string tempRoot)
    {
        var projADir = Path.Combine(tempRoot, "ProjAlpha");
        var projBDir = Path.Combine(tempRoot, "ProjBeta");
        var projLockedDir = Path.Combine(tempRoot, "ProjLocked");
        Directory.CreateDirectory(projADir);
        Directory.CreateDirectory(projBDir);
        Directory.CreateDirectory(projLockedDir);

        var connGuid = "{11111111-2222-3333-4444-555555555555}";
        var dwConn = new ConnectionManagerDocument
        {
            DtsId = connGuid,
            RefId = "Project.ConnectionManagers[DW_Conn]",
            ObjectName = "DW_Conn",
            CreationName = "OLEDB",
            ConnectionString = string.Join(";",
                "Data Source=sql-prod-01.internal",
                "Initial Catalog=SalesDW",
                "Provider=MSOLEDBSQL.1",
                "Password=SECRET_CS_PASSWORD_101",
                "Pwd=SECRET_CS_PWD_102",
                "AccountKey=SECRET_CS_ACCKEY_103",
                "AccessToken=SECRET_CS_ACCTOK_104",
                "SharedAccessSignature=SECRET_CS_SAS_105",
                "ClientSecret=SECRET_CS_CLIENTSEC_106",
                "ApiKey=SECRET_CS_APIKEY_107",
                "Token=SECRET_CS_TOKEN_108")
        };
        dwConn.PropertyExpressions.Add(new SsisPropertyExpression(
            "ServerName",
            "@[$Project::TargetEnv] + \".corp.local\""));
        dwConn.PropertyExpressions.Add(new SsisPropertyExpression(
            "ConnectionString",
            "\"Data Source=\" + @[$Project::TargetEnv] + \";Password='EXPR_CS_PWD_997;EXPR_CS_SEMI_997B';AccountKey=EXPR_CS_KEY_998;ApiKey=\\\"EXPR_CS_API_999;EXPR_CS_API_SEMI_999B\\\";\""));
        File.WriteAllText(
            Path.Combine(projADir, "DW_Conn.conmgr"),
            ConnectionManagerSerializer.Write(dwConn, stripSensitive: false),
            new UTF8Encoding(false));

        var projectParams = new ProjectParamsDocument();
        projectParams.Parameters.Add(new SsisProjectParameter
        {
            Name = "TargetEnv",
            Id = "{AAAA1111-0000-0000-0000-000000000001}",
            DataType = 18,
            Value = "ProdWest",
            Sensitive = false,
            Description = "Target environment name"
        });
        projectParams.Parameters.Add(new SsisProjectParameter
        {
            Name = "ApiTokenSecret",
            Id = "{AAAA1111-0000-0000-0000-000000000002}",
            DataType = 18,
            Value = "SUPER_SECRET_PROJECT_PARAM_991",
            Sensitive = true,
            Description = "Sensitive token parameter"
        });
        File.WriteAllText(
            Path.Combine(projADir, "Project.params"),
            ProjectParamsSerializer.Write(projectParams, stripSensitive: false),
            new UTF8Encoding(false));

        // Build rich package in ProjAlpha
        var sqlNs = XNamespace.Get("www.microsoft.com/sqlserver/dts/tasks/sqltask");
        var execSqlTask = new DtsxExecutable
        {
            DtsId = "{E0000001-0000-0000-0000-000000000001}",
            RefId = "Package\\Truncate Staging",
            ObjectName = "Truncate Staging",
            CreationName = "Microsoft.ExecuteSQLTask",
            Description = "Clears staging orders before load",
            RawObjectData = new XElement(
                SsisNamespaces.Dts + "ObjectData",
                new XElement(
                    sqlNs + "SqlTaskData",
                    new XAttribute(sqlNs + "Connection", connGuid),
                    new XAttribute(sqlNs + "SqlStatementSource", "DELETE FROM [dbo].[SalesOrders] WHERE BatchId = ?"),
                    new XElement(
                        sqlNs + "ParameterBinding",
                        new XAttribute(sqlNs + "ParameterName", "0"),
                        new XAttribute(sqlNs + "DtsVariableName", "User::BatchId"),
                        new XAttribute(sqlNs + "ParameterDirection", "Input")),
                    new XElement(sqlNs + "ResultBinding", new XAttribute(sqlNs + "DtsVariableName", "User::BatchId")),
                    new XElement(sqlNs + "ResultBinding", new XAttribute(sqlNs + "Sensitive", "-1"),
                        new XAttribute(sqlNs + "DtsVariableName", "User::PrivateBinding"))))
        };
        execSqlTask.PropertyExpressions.Add(new SsisPropertyExpression(
            "Description",
            "\"Load for \" + @[$Project::TargetEnv]"));

        var dftPipeline = new DtsxDataFlowPipeline();
        var oleSource = new DtsxPipelineComponent
        {
            Id = "10",
            RefId = "Package\\Load Sales DFT\\OLE DB Source",
            Name = "OLE DB Source",
            ComponentClassId = "Microsoft.OLEDBSource",
        };
        oleSource.Connections.Add(new DtsxComponentConnection
        {
            Name = "OleDbConnection",
            ConnectionManagerId = connGuid,
            ConnectionManagerRefId = "Project.ConnectionManagers[DW_Conn]"
        });
        oleSource.Properties.Add(new DtsxComponentProperty
        {
            Name = "SqlCommand",
            Value = "SELECT OrderId, CustomerId, Amount FROM dbo.SalesOrders WHERE IsActive = 1"
        });
        oleSource.Properties.Add(new DtsxComponentProperty
        {
            Name = "SqlCommandVariable",
            Value = "User::BatchId"
        });
        oleSource.Properties.Add(new DtsxComponentProperty
        {
            Name = "OpenRowset",
            Value = "[dbo].[SalesOrders]"
        });
        oleSource.Properties.Add(new DtsxComponentProperty
        {
            Name = "SecretComponentKey",
            State = "encrypted",
            Value = "SUPER_SECRET_COMP_PROP_994"
        });
        oleSource.UnknownElements.Add(new XElement(
            SsisNamespaces.XmlEnc + "EncryptedData",
            "SUPER_SECRET_XML_ENC_995"));

        var derivedCol = new DtsxPipelineComponent
        {
            Id = "20",
            RefId = "Package\\Load Sales DFT\\Derived Audit",
            Name = "Derived Audit",
            ComponentClassId = "Microsoft.DerivedColumn",
        };
        var derivedOut = new DtsxComponentOutput { Id = "21", Name = "Derived Column Output" };
        var auditCol = new DtsxPipelineColumn { Id = "22", Name = "AuditTag", LineageId = "22" };
        auditCol.UnknownElements.Add(new XElement(
            "properties",
            new XElement("property", new XAttribute("name", "FriendlyExpression"), "@[$Project::TargetEnv] + \"_\" + (DT_WSTR, 20)@[User::BatchId]")));
        derivedOut.OutputColumns.Add(auditCol);
        derivedCol.Outputs.Add(derivedOut);

        var oleDest = new DtsxPipelineComponent
        {
            Id = "30",
            RefId = "Package\\Load Sales DFT\\OLE DB Dest",
            Name = "OLE DB Dest",
            ComponentClassId = "Microsoft.OLEDBDestination",
        };
        oleDest.Properties.Add(new DtsxComponentProperty { Name = "OpenRowset", Value = "[dbo].[SalesOrdersArchive]" });

        dftPipeline.Components.Add(oleSource);
        dftPipeline.Components.Add(derivedCol);
        dftPipeline.Components.Add(oleDest);
        var scriptComponent = new DtsxPipelineComponent
        {
            Id = "14", RefId = "Package\\Load Sales DFT\\Count", Name = "Count", ComponentClassId = "Microsoft.ScriptComponent"
        };
        scriptComponent.Properties.Add(new DtsxComponentProperty { Name = "ReadOnlyVariables", Value = "User::TotalAmount,  User::Total" });
        dftPipeline.Components.Add(scriptComponent);

        var dftTask = new DtsxExecutable
        {
            DtsId = "{E0000002-0000-0000-0000-000000000002}",
            RefId = "Package\\Load Sales DFT",
            ObjectName = "Load Sales DFT",
            CreationName = "Microsoft.Pipeline",
            DataFlow = dftPipeline
        };

        var pkg = new DtsxPackage
        {
            DtsId = "{P0000001-0000-0000-0000-000000000001}",
            ObjectName = "LoadSales",
            ProtectionLevel = SsisProtectionLevel.EncryptSensitiveWithUserKey,
        };
        pkg.PackageParameters.Add(new DtsxPackageParameter
        {
            DtsId = "{PP000001-0000-0000-0000-000000000001}",
            ObjectName = "PkgSecretParam",
            Sensitive = true,
            Value = "SUPER_SECRET_PKG_PARAM_992"
        });
        pkg.Variables.Add(new DtsxVariable
        {
            DtsId = "{V0000001-0000-0000-0000-000000000001}",
            Namespace = "User",
            ObjectName = "BatchId",
            DataType = 3,
            Value = "42"
        });
        pkg.Variables.Add(new DtsxVariable
        {
            DtsId = "{V0000002-0000-0000-0000-000000000002}",
            Namespace = "User",
            ObjectName = "SecretVar",
            DataType = 8,
            Sensitive = true,
            Value = "SUPER_SECRET_VAR_993",
            Expression = "\"SENSITIVE_VAR_EXPR_SECRET_996\""
        });
        pkg.Executables.Add(execSqlTask);
        pkg.Executables.Add(dftTask);
        pkg.Executables.Add(new DtsxExecutable
        {
            DtsId = "{E0000003-0000-0000-0000-000000000003}", ObjectName = "Count Customers", CreationName = "Microsoft.ScriptTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData", new XElement("ScriptProject",
                new XAttribute("ReadOnlyVariables", "User::TotalAmount"), new XAttribute("ReadWriteVariables", "User::Total")))
        });
        pkg.PrecedenceConstraints.Add(new DtsxPrecedenceConstraint
        {
            DtsId = "{PC000001-0000-0000-0000-000000000001}",
            From = "Package\\Truncate Staging",
            To = "Package\\Load Sales DFT",
            EvalOp = 3,
            Expression = "@[User::BatchId] > 0"
        });

        File.WriteAllText(
            Path.Combine(projADir, "LoadSales.dtsx"),
            DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit, stripSensitive: false),
            new UTF8Encoding(false));

        // Externalized C# script in ProjAlpha + oversized script (>2 MiB) that must be skipped safely
        var scriptDir = Path.Combine(projADir, "scripts", "LoadSales", "ValidateBatch");
        Directory.CreateDirectory(scriptDir);
        File.WriteAllText(
            Path.Combine(scriptDir, "ScriptMain.cs"),
            "using System;\npublic class ScriptMain {\n    public void Main() {\n        var batch = Dts.Variables[\"User::BatchId\"].Value;\n        var conn = Dts.Connections[\"DW_Conn\"];\n        var marker = \"UNIQUE_SCRIPT_TOKEN_7C\";\n    }\n}\n",
            new UTF8Encoding(false));
        File.WriteAllText(
            Path.Combine(scriptDir, "OversizedScript.cs"),
            "// OVERSIZED_SCRIPT_SECRET_MARKER\n" + new string('x', SsisSearchLimits.MaxScriptFileBytes + 1024),
            new UTF8Encoding(false));

        var projA = new SsisProject
        {
            Name = "ProjAlpha",
            ProjectGuid = "{10000000-0000-0000-0000-000000000001}",
            DeploymentModel = SsisDeploymentModel.Project,
            TargetServerVersion = SsisTargetServerVersion.SqlServer2022,
            ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
        };
        projA.Packages.Add(new SsisProjectPackageEntry { Name = "LoadSales.dtsx", RelativePath = "LoadSales.dtsx", EntryPoint = true });
        projA.ConnectionManagers.Add(new SsisProjectConnectionEntry { Name = "DW_Conn.conmgr", RelativePath = "DW_Conn.conmgr" });
        var projAPath = Path.Combine(projADir, "ProjAlpha.dtproj");
        File.WriteAllText(projAPath, SsisProjectSerializer.Write(projA), new UTF8Encoding(false));

        // Second project ProjBeta referencing the same table
        var pkgB = new DtsxPackage { DtsId = "{P0000002-0000-0000-0000-000000000002}", ObjectName = "ExportSales" };
        pkgB.Executables.Add(new DtsxExecutable
        {
            DtsId = "{E0000003-0000-0000-0000-000000000003}",
            RefId = "Package\\Count Orders",
            ObjectName = "Count Orders",
            CreationName = "Microsoft.ExecuteSQLTask",
            RawObjectData = new XElement(
                SsisNamespaces.Dts + "ObjectData",
                new XElement(sqlNs + "SqlTaskData", new XAttribute(sqlNs + "SqlStatementSource", "SELECT COUNT(*) FROM dbo.SalesOrders")))
        });
        File.WriteAllText(Path.Combine(projBDir, "ExportSales.dtsx"), DtsxSerializer.Write(pkgB), new UTF8Encoding(false));

        var projB = new SsisProject
        {
            Name = "ProjBeta",
            ProjectGuid = "{20000000-0000-0000-0000-000000000002}",
            DeploymentModel = SsisDeploymentModel.Project,
            TargetServerVersion = SsisTargetServerVersion.SqlServer2022,
            ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
        };
        projB.Packages.Add(new SsisProjectPackageEntry { Name = "ExportSales.dtsx", RelativePath = "ExportSales.dtsx", EntryPoint = true });
        var projBPath = Path.Combine(projBDir, "ProjBeta.dtproj");
        File.WriteAllText(projBPath, SsisProjectSerializer.Write(projB), new UTF8Encoding(false));

        var projLockedPath = Path.Combine(projLockedDir, "ProjLocked.dtproj");
        File.WriteAllText(projLockedPath, SsisProjectSerializer.Write(new SsisProject
        {
            Name = "ProjLocked",
            ProjectGuid = "{30000000-0000-0000-0000-000000000003}",
            ProtectionLevel = SsisProtectionLevel.EncryptAllWithPassword
        }), new UTF8Encoding(false));

        using var dispatcher = new SsisStudioDispatcher();
        var sessionId = dispatcher.State.CreateOrGetSession("search-session-1");
        var targets = new List<SsisStudioSearchProjectTargetDto>
        {
            new("proj-a", "ProjAlpha", tempRoot, projAPath, Locked: false, Unloaded: false),
            new("proj-b", "ProjBeta", tempRoot, projBPath, Locked: false, Unloaded: false),
            new("proj-locked", "ProjLocked", tempRoot, projLockedPath, Locked: true, Unloaded: false),
        };

        // 1. Cross-project search (first call builds snapshot: FromCache == false)
        var sqlSearchArgs = JsonSerializer.SerializeToElement(
            new SsisStudioSearchQueryArgs(sessionId, "SalesOrders", targets, Categories: ["sql"]),
            json);
        var sqlRes = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.query", sqlSearchArgs, json, CancellationToken.None).ConfigureAwait(false);
        check(!sqlRes.FromCache, "first search builds snapshot lazily (fromCache == false)");
        check(sqlRes.LockedProjectsSkipped.Count == 1 && sqlRes.LockedProjectsSkipped[0] == "ProjLocked", "locked project reported in lockedProjectsSkipped");
        check(sqlRes.Matches.Any(m => m.ProjectKey == "proj-a" && m.Surface == "controlFlow"), "finds Execute SQL in ProjAlpha");
        check(sqlRes.Matches.Any(m => m.ProjectKey == "proj-a" && m.Surface == "dataFlow"), "finds Data Flow SqlCommand/OpenRowset in ProjAlpha");
        check(sqlRes.Matches.Any(m => m.ProjectKey == "proj-b"), "finds Execute SQL across second project ProjBeta");
        check(sqlRes.Matches.All(m => m.Category == "sql"), "category filter restricts strictly to sql");

        // 2. Second search hits per-session cached snapshot (FromCache == true)
        var scriptSearchArgs = JsonSerializer.SerializeToElement(
            new SsisStudioSearchQueryArgs(sessionId, "UNIQUE_SCRIPT_TOKEN_7C", targets, Categories: ["scripts"]),
            json);
        var scriptRes = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.query", scriptSearchArgs, json, CancellationToken.None).ConfigureAwait(false);
        check(scriptRes.FromCache, "subsequent search reuses cached session snapshot (fromCache == true)");
        check(scriptRes.Matches.Count == 1, "finds externalized C# script match");
        check(scriptRes.Matches[0].Surface == "script" && scriptRes.Matches[0].Line == 6 && scriptRes.Matches[0].Column > 1, "externalized script match reports exact 1-based line and column");
        check(scriptRes.Matches[0].ScriptRelativePath == "scripts/LoadSales/ValidateBatch/ScriptMain.cs", "externalized script match carries relative script path");

        // 3. Comprehensive secret non-leakage check across ALL secret types and ALL 8 connection-string keys!
        var forbiddenSecrets = new[]
        {
            "SUPER_SECRET_PROJECT_PARAM_991",
            "SUPER_SECRET_PKG_PARAM_992",
            "SUPER_SECRET_VAR_993",
            "SUPER_SECRET_COMP_PROP_994",
            "SUPER_SECRET_XML_ENC_995",
            "SENSITIVE_VAR_EXPR_SECRET_996",
            "EXPR_CS_PWD_997",
            "EXPR_CS_SEMI_997B",
            "EXPR_CS_KEY_998",
            "EXPR_CS_API_999",
            "EXPR_CS_API_SEMI_999B",
            "OVERSIZED_SCRIPT_SECRET_MARKER",
            "SECRET_CS_PASSWORD_101",
            "SECRET_CS_PWD_102",
            "SECRET_CS_ACCKEY_103",
            "SECRET_CS_ACCTOK_104",
            "SECRET_CS_SAS_105",
            "SECRET_CS_CLIENTSEC_106",
            "SECRET_CS_APIKEY_107",
            "SECRET_CS_TOKEN_108",
        };
        foreach (var secret in forbiddenSecrets)
        {
            var probeArgs = JsonSerializer.SerializeToElement(new SsisStudioSearchQueryArgs(sessionId, secret, targets), json);
            var probeRes = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.query", probeArgs, json, CancellationToken.None).ConfigureAwait(false);
            check(probeRes.Matches.Count == 0, $"secret value is never indexed or returned: {secret}");
        }

        // Verify sensitive parameter/variable *names* ARE still findable while their values are redacted
        var sensitiveNameArgs = JsonSerializer.SerializeToElement(new SsisStudioSearchQueryArgs(sessionId, "ApiTokenSecret", targets), json);
        var sensitiveNameRes = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.query", sensitiveNameArgs, json, CancellationToken.None).ConfigureAwait(false);
        check(sensitiveNameRes.Matches.Count == 1 && !sensitiveNameRes.Matches[0].Snippet.Contains("SUPER_SECRET", StringComparison.Ordinal), "sensitive param name is searchable with redacted snippet");

        // Verify non-sensitive connection properties ARE searchable
        var connSearchArgs = JsonSerializer.SerializeToElement(new SsisStudioSearchQueryArgs(sessionId, "sql-prod-01", targets, Categories: ["connections"]), json);
        var connSearchRes = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.query", connSearchArgs, json, CancellationToken.None).ConfigureAwait(false);
        check(connSearchRes.Matches.Count == 1 && !connSearchRes.Matches[0].Snippet.Contains("SECRET_CS_", StringComparison.Ordinal), "sanitized connection string is searchable without leaking secret keys");

        // 4. Semantic Find All References: Variable (User::BatchId)
        var varRefsArgs = JsonSerializer.SerializeToElement(new SsisStudioFindReferencesArgs(sessionId, "@[User::BatchId]", "auto", targets), json);
        var varRefs = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.references", varRefsArgs, json, CancellationToken.None).ConfigureAwait(false);
        check(varRefs.FromCache, "findAllReferences reuses cached snapshot");
        check(varRefs.NormalizedSymbol == "User::BatchId" && varRefs.SymbolKind == "variable", "normalizes @[User::BatchId] to variable");
        check(varRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.Declaration && m.Surface == "variables"), "finds User::BatchId declaration");
        check(varRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.Expression && m.Surface == "controlFlow"), "finds User::BatchId in precedence constraint expression");
        check(varRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.Expression && m.Surface == "dataFlow"), "finds User::BatchId in Derived Column expression");
        check(varRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.VariableBinding && m.Surface == "dataFlow"), "finds User::BatchId in Data Flow SqlCommandVariable");
        check(varRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.VariableBinding && m.Surface == "controlFlow"), "finds User::BatchId in Execute SQL ParameterBinding");
        var bindings = varRefs.Matches.Where(m => m.ReferenceKind == SsisReferenceKinds.VariableBinding && m.NodeId == execSqlTask.DtsId).ToList();
        check(bindings.Count == 2 && bindings.All(m => m.Snippet.Substring(m.MatchStart, m.MatchLength) == "User::BatchId"),
            "UI-676 Execute SQL references highlight just the binding, once per occurrence");
        var bindingArgs = JsonSerializer.SerializeToElement(new SsisStudioSearchQueryArgs(sessionId, "BatchId|PrivateBinding",
            targets, Categories: ["variables"], UseRegex: true), json);
        var bindingResults = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.query", bindingArgs, json, CancellationToken.None);
        var taskBindings = bindingResults.Matches.Where(m => m.NodeId == execSqlTask.DtsId).ToList();
        check(taskBindings.Count == 2 && taskBindings.All(m => m.Surface == "controlFlow" && m.Snippet == "User::BatchId"
            && m.MatchStart == 6 && m.MatchLength == 7) && taskBindings.Select(m => m.LocationLabel).Distinct().Count() == 2,
            "UI-677 Find in Solution returns parameter and result names as distinct task targets and omits sensitive bindings");
        check(varRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.Script && m.Surface == "script"), "finds User::BatchId in externalized C# script");
        check(varRefs.Matches.All(m => m.MatchLength == 0 ? !m.Snippet.Contains("User::BatchId", StringComparison.Ordinal)
            : m.Snippet.Substring(m.MatchStart, m.MatchLength) == "User::BatchId"),
            "UI-676 declarations, scripts, bindings and expressions highlight only the variable name");
        var totalArgs = JsonSerializer.SerializeToElement(new SsisStudioFindReferencesArgs(sessionId, "User::Total", "variable", targets), json);
        var totals = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.references", totalArgs, json, CancellationToken.None);
        var csvHits = totals.Matches.Where(m => m.Category == SsisSearchCategories.Scripts).ToList();
        check(csvHits.Count == 2 && csvHits.All(m => m.MatchLength == 11 && m.MatchStart == m.Snippet.LastIndexOf("User::Total", StringComparison.Ordinal))
            && totals.Matches.Any(m => m.Snippet.StartsWith("Count Customers", StringComparison.Ordinal) && m.MatchLength == 0),
            "UI-676 task and component lists distinguish Total from an earlier TotalAmount and leave task titles unmarked");

        // 5. Semantic Find All References: Project Parameter ($Project::TargetEnv)
        var paramRefsArgs = JsonSerializer.SerializeToElement(new SsisStudioFindReferencesArgs(sessionId, "$Project::TargetEnv", "parameter", targets), json);
        var paramRefs = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.references", paramRefsArgs, json, CancellationToken.None).ConfigureAwait(false);
        check(paramRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.Declaration && m.Surface == "projectParams"), "finds $Project::TargetEnv declaration in Project.params");
        check(paramRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.Expression && m.Surface == "connections"), "finds $Project::TargetEnv in connection PropertyExpression");
        check(paramRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.Expression && m.Surface == "connections" && m.LocationLabel.Contains("ConnectionString", StringComparison.Ordinal) && !m.Snippet.Contains("EXPR_CS_", StringComparison.Ordinal)), "finds $Project::TargetEnv in PropertyExpression[ConnectionString] with inline secrets redacted");
        check(paramRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.Expression && m.Surface == "controlFlow"), "finds $Project::TargetEnv in task PropertyExpression");
        check(paramRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.Expression && m.Surface == "dataFlow"), "finds $Project::TargetEnv in Derived Column expression");

        // 5b. Semantic Find All References: Canvas right-click raw DTSID GUID & Data Flow RefId resolution
        var taskGuidRefsArgs = JsonSerializer.SerializeToElement(
            new SsisStudioFindReferencesArgs(sessionId, "{E0000001-0000-0000-0000-000000000001}", "auto", targets),
            json);
        var taskGuidRefs = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.references", taskGuidRefsArgs, json, CancellationToken.None).ConfigureAwait(false);
        check(
            taskGuidRefs.NormalizedSymbol == "Truncate Staging" && taskGuidRefs.SymbolKind == SsisSymbolKinds.Component &&
            taskGuidRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.Declaration && m.Surface == "controlFlow" && m.SymbolName == "Truncate Staging"),
            "findAllReferences resolves Control Flow task raw DTSID GUID to component declaration");

        var dfRefIdArgs = JsonSerializer.SerializeToElement(
            new SsisStudioFindReferencesArgs(sessionId, "Package\\Load Sales DFT\\OLE DB Source", "auto", targets),
            json);
        var dfRefIdRefs = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.references", dfRefIdArgs, json, CancellationToken.None).ConfigureAwait(false);
        check(
            dfRefIdRefs.NormalizedSymbol == "OLE DB Source" && dfRefIdRefs.SymbolKind == SsisSymbolKinds.Component &&
            dfRefIdRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.Declaration && m.Surface == "dataFlow" && m.SymbolName == "OLE DB Source"),
            "findAllReferences resolves Data Flow component RefId to component declaration");

        // 5c. Snapshot entry-cap sets filesTruncated = true (never silently truncates)
        var cappedSnap = SsisSolutionSearchEngine.BuildSnapshot(
            "entry-cap-check",
            [new SsisSearchProjectSource("proj-a", "ProjAlpha", tempRoot, projAPath)],
            maxEntries: 3);
        check(cappedSnap.Entries.Count == 3 && cappedSnap.FilesTruncated, "snapshot entry cap sets FilesTruncated = true");

        // 5d. Symlink / junction cycle in external scripts directory terminates cleanly without infinite recursion
        var loopDir = Path.Combine(projADir, "scripts", "CycleLoop");
        var cycleCreated = TryCreateDirectoryCycleLink(loopDir, Path.Combine(projADir, "scripts"));
        if (cycleCreated)
        {
            try
            {
                var swCycle = Stopwatch.StartNew();
                var cycleSnap = SsisSolutionSearchEngine.BuildSnapshot(
                    "cycle-check",
                    [new SsisSearchProjectSource("proj-a", "ProjAlpha", tempRoot, projAPath)]);
                swCycle.Stop();
                var scriptHits = SsisSolutionSearchEngine.Search(cycleSnap, new SsisSolutionSearchQuery("UNIQUE_SCRIPT_TOKEN_7C", Categories: ["scripts"]));
                check(swCycle.ElapsedMilliseconds < 5_000 && scriptHits.Matches.Count == 1, $"directory cycle in scripts/ terminates cleanly without duplicating matches ({swCycle.ElapsedMilliseconds} ms)");
            }
            finally
            {
                try { Directory.Delete(loopDir, recursive: false); } catch { /* best-effort cleanup */ }
            }
        }

        // 6. Semantic Find All References: Connection Manager (DW_Conn — matches GUID bindings too!)
        var connRefsArgs = JsonSerializer.SerializeToElement(new SsisStudioFindReferencesArgs(sessionId, "DW_Conn", "connection", targets), json);
        var connRefs = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.references", connRefsArgs, json, CancellationToken.None).ConfigureAwait(false);
        check(connRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.Declaration && m.Surface == "connections"), "finds DW_Conn declaration");
        check(connRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.ConnectionBinding && m.Surface == "controlFlow"), "finds DW_Conn Execute SQL binding via GUID");
        check(connRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.ConnectionBinding && m.Surface == "dataFlow"), "finds DW_Conn Data Flow component binding");
        check(connRefs.Matches.Any(m => m.ReferenceKind == SsisReferenceKinds.Script && m.Surface == "script"), "finds DW_Conn in C# script");

        // 7. Cache invalidation on unloadProject & closeSolution & forceRefresh
        var refreshArgs = JsonSerializer.SerializeToElement(new SsisStudioSearchQueryArgs(sessionId, "SalesOrders", targets, ForceRefresh: true), json);
        var refreshRes = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.query", refreshArgs, json, CancellationToken.None).ConfigureAwait(false);
        check(!refreshRes.FromCache, "forceRefresh rebuilds snapshot");

        var unloadArgs = JsonSerializer.SerializeToElement(new SsisStudioUnloadProjectArgs(sessionId, "proj-b"), json);
        await dispatcher.DispatchAsync("ssisStudio.unloadProject", unloadArgs, json, CancellationToken.None).ConfigureAwait(false);
        var postUnloadRes = (SsisStudioSearchResultDto)await dispatcher.DispatchAsync("ssisStudio.search.query", sqlSearchArgs, json, CancellationToken.None).ConfigureAwait(false);
        check(!postUnloadRes.FromCache, "unloadProject invalidates cached search snapshot");

        var closeArgs = JsonSerializer.SerializeToElement(new SsisStudioCloseSolutionArgs(sessionId), json);
        await dispatcher.DispatchAsync("ssisStudio.closeSolution", closeArgs, json, CancellationToken.None).ConfigureAwait(false);
        check(!dispatcher.State.TryGetSearchSnapshot(sessionId, string.Empty, out _), "closeSolution drops cached search snapshot");
    }

    private static void RunBoundsAndReDoSChecks(Action<bool, string> check)
    {
        // Build synthetic snapshot with long lines & many entries for bounds & ReDoS checks
        var longLine = new string('a', 4000) + "NEEDLE_CENTER" + new string('b', 4000);
        var entries = new List<SsisIndexedEntry>
        {
            new(
                SsisSearchCategories.Sql, "proj-1", "ProjOne", "Pkg.dtsx", "Pkg", SsisSearchSurfaces.ControlFlow,
                "{1}", null, null, "LongTask", "Pkg › LongTask", longLine, null, null, null, null, [])
        };
        for (var i = 0; i < 600; i++)
        {
            entries.Add(new SsisIndexedEntry(
                SsisSearchCategories.Components, "proj-1", "ProjOne", "Pkg.dtsx", "Pkg", SsisSearchSurfaces.ControlFlow,
                $"node-{i}", null, null, $"Task_{i}", $"Pkg › Task_{i}", $"REPEAT_HIT_TOKEN_{i}",
                SsisSymbolKinds.Component, string.Empty, $"Task_{i}", $"node-{i}", []));
        }

        var snapshot = new SsisSolutionSearchSnapshot("k", entries, [], 10, filesTruncated: false, DateTimeOffset.UtcNow);

        // 1. ReDoS resistance: catastrophic backtracking pattern completes rapidly under RegexOptions.NonBacktracking
        var sw = Stopwatch.StartNew();
        var redosRes = SsisSolutionSearchEngine.Search(
            snapshot,
            new SsisSolutionSearchQuery("(a+)+c", UseRegex: true));
        sw.Stop();
        check(redosRes.Matches.Count == 0 && sw.ElapsedMilliseconds < 2_000, $"NonBacktracking regex resists catastrophic backtracking ({sw.ElapsedMilliseconds} ms)");

        // 2. NonBacktracking strictly refuses backtracking-only features (backreference \1) — proves NonBacktracking is active
        var backRefRejected = false;
        try
        {
            _ = SsisSolutionSearchEngine.Search(snapshot, new SsisSolutionSearchQuery(@"(a)\1", UseRegex: true));
        }
        catch (SsisCoreException ex) when (ex.Code == "INVALID_REGEX")
        {
            backRefRejected = true;
        }
        check(backRefRejected, "NonBacktracking rejects backreference regex with INVALID_REGEX");

        // 3. maxPatternChars (256) enforcement
        var patternTooLong = false;
        try
        {
            _ = SsisSolutionSearchEngine.Search(snapshot, new SsisSolutionSearchQuery(new string('x', SsisSearchLimits.MaxPatternChars + 1)));
        }
        catch (SsisCoreException ex) when (ex.Code == SsisErrorCodes.InvalidFormat)
        {
            patternTooLong = true;
        }
        check(patternTooLong, "pattern > 256 chars is rejected");

        // 4. maxMatches (500) truncation
        var capRes = SsisSolutionSearchEngine.Search(snapshot, new SsisSolutionSearchQuery("REPEAT_HIT_TOKEN"));
        check(capRes.Matches.Count == SsisSearchLimits.MaxMatches && capRes.Truncated, "maxMatches caps results at 500 with truncated=true");

        // 5. maxSnippetChars (240) bounding + valid highlight offsets
        var snipRes = SsisSolutionSearchEngine.Search(snapshot, new SsisSolutionSearchQuery("NEEDLE_CENTER"));
        check(snipRes.Matches.Count == 1, "finds needle in long line");
        var m = snipRes.Matches[0];
        check(m.Snippet.Length <= SsisSearchLimits.MaxSnippetChars, $"snippet length ({m.Snippet.Length}) <= 240");
        check(m.MatchStart >= 0 && m.MatchStart + m.MatchLength <= m.Snippet.Length && m.Snippet.Substring(m.MatchStart, m.MatchLength) == "NEEDLE_CENTER", "snippet highlight span matches needle exactly");

        // 6. CancellationToken honored
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        var cancelled = false;
        try
        {
            _ = SsisSolutionSearchEngine.Search(snapshot, new SsisSolutionSearchQuery("REPEAT_HIT_TOKEN"), token: cts.Token);
        }
        catch (OperationCanceledException)
        {
            cancelled = true;
        }
        check(cancelled, "honors CancellationToken");
    }

    private static async Task RunEncryptedUnlockAndRedactionChecksAsync(Action<bool, string> check, string tempRoot)
    {
        var encDir = Path.Combine(tempRoot, "ProjEnc");
        Directory.CreateDirectory(encDir);
        const string password = "StrongProjectPassword!7C";
        var crypto = new SsisPasswordCryptoProvider();

        var encParams = new ProjectParamsDocument();
        encParams.Parameters.Add(new SsisProjectParameter { Name = "PublicHost", Value = "analytics.internal", Sensitive = false });
        encParams.Parameters.Add(new SsisProjectParameter { Name = "MasterSecret", Value = "ENCRYPTED_PARAM_LEAK_GUARD_777", Sensitive = true });
        var paramsXml = crypto.EncryptProjectParamsXml(ProjectParamsSerializer.Write(encParams), password.AsSpan(), SsisProtectionLevel.EncryptAllWithPassword);
        File.WriteAllText(Path.Combine(encDir, "Project.params"), paramsXml, new UTF8Encoding(false));

        var encPkg = new DtsxPackage
        {
            DtsId = "{PE000001-0000-0000-0000-000000000001}",
            ObjectName = "EncryptedPkg",
            ProtectionLevel = SsisProtectionLevel.EncryptAllWithPassword
        };
        encPkg.Variables.Add(new DtsxVariable { ObjectName = "SafeQueryHint", Value = "VISIBLE_DECRYPTED_NONSECRET_778", Sensitive = false });
        encPkg.Variables.Add(new DtsxVariable { ObjectName = "VaultPin", Value = "ENCRYPTED_VAR_LEAK_GUARD_779", Sensitive = true });
        var pkgXml = crypto.EncryptPackageXml(DtsxSerializer.Write(encPkg), password.AsSpan(), SsisProtectionLevel.EncryptAllWithPassword);
        File.WriteAllText(Path.Combine(encDir, "EncryptedPkg.dtsx"), pkgXml, new UTF8Encoding(false));

        var encProj = new SsisProject
        {
            Name = "ProjEnc",
            ProjectGuid = "{40000000-0000-0000-0000-000000000004}",
            ProtectionLevel = SsisProtectionLevel.EncryptAllWithPassword
        };
        encProj.Packages.Add(new SsisProjectPackageEntry { Name = "EncryptedPkg.dtsx", RelativePath = "EncryptedPkg.dtsx", EntryPoint = true });
        var dtprojPath = Path.Combine(encDir, "ProjEnc.dtproj");
        var dtprojXml = crypto.EncryptDtprojXml(SsisProjectSerializer.Write(encProj), password.AsSpan(), SsisProtectionLevel.EncryptAllWithPassword);
        File.WriteAllText(dtprojPath, dtprojXml, new UTF8Encoding(false));

        // Unlocked project: non-sensitive decrypted content IS searchable, sensitive decrypted values are NEVER indexed!
        var snapUnlocked = SsisSolutionSearchEngine.BuildSnapshot(
            "enc-unlocked",
            [new SsisSearchProjectSource("proj-enc", "ProjEnc", tempRoot, dtprojPath, Password: password, Locked: false)],
            crypto: crypto);
        var visibleRes = SsisSolutionSearchEngine.Search(snapUnlocked, new SsisSolutionSearchQuery("VISIBLE_DECRYPTED_NONSECRET_778"));
        var paramLeakRes = SsisSolutionSearchEngine.Search(snapUnlocked, new SsisSolutionSearchQuery("ENCRYPTED_PARAM_LEAK_GUARD_777"));
        var varLeakRes = SsisSolutionSearchEngine.Search(snapUnlocked, new SsisSolutionSearchQuery("ENCRYPTED_VAR_LEAK_GUARD_779"));
        check(visibleRes.Matches.Count == 1, "unlocked EncryptAllWithPassword project indexes non-sensitive content");
        check(paramLeakRes.Matches.Count == 0, "unlocked EncryptAllWithPassword project NEVER indexes decrypted Sensitive=1 project param");
        check(varLeakRes.Matches.Count == 0, "unlocked EncryptAllWithPassword project NEVER indexes decrypted Sensitive=1 variable");

        // Locked project (no password): reported in lockedProjectsSkipped without throwing
        var snapLocked = SsisSolutionSearchEngine.BuildSnapshot(
            "enc-locked",
            [new SsisSearchProjectSource("proj-enc", "ProjEnc", tempRoot, dtprojPath, Password: null, Locked: false)],
            crypto: crypto);
        check(snapLocked.LockedProjectsSkipped.Contains("ProjEnc"), "encrypted project without password is skipped gracefully and reported");

        await Task.CompletedTask;
    }

    private static bool TryCreateDirectoryCycleLink(string linkPath, string targetDir)
    {
        try
        {
            Directory.CreateSymbolicLink(linkPath, targetDir);
            return true;
        }
        catch
        {
            // On Windows without Developer Mode / elevation, symlinks may throw; fall back to an NTFS directory junction.
            if (!OperatingSystem.IsWindows()) return false;
            try
            {
                using var proc = Process.Start(new ProcessStartInfo
                {
                    FileName = "cmd.exe",
                    Arguments = $"/c mklink /J \"{linkPath}\" \"{targetDir}\"",
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                });
                proc?.WaitForExit(5_000);
                return proc?.ExitCode == 0 && Directory.Exists(linkPath);
            }
            catch
            {
                return false;
            }
        }
    }
}
