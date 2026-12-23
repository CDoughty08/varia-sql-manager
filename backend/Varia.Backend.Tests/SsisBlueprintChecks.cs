using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Blueprints;
using Varia.Ssis.Core.DataFlow;
using Varia.Ssis.Core.Scripts;

namespace Varia.Backend.Tests;

/// <summary>
/// Comprehensive offline checks for PR 6B: Cross-Project Control Flow &amp; Data Flow Blueprints,
/// unconditional secret/credential stripping, deterministic DTSID/RefId/EventHandler expansion,
/// dual ConnectionManagerID+ConnectionManagerRefId binding, integer + Format-8 RefId lineageId &amp;
/// <c>#{...}</c>/<c>#&lt;id&gt;</c> expression remapping, script-bearing fresh <c>VSTAProjectName</c>
/// allocation, <see cref="SsisPathGuard"/> containment &amp; bounded JSON/BOM safety, and backend RPCs.
/// </summary>
static class SsisBlueprintChecks
{
    public const string Argument = "--ssis-blueprints";

    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-ssis-pr6b-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);

        try
        {
            RunSidecarBlueprintInstanceRefChecks(check);
            RunBlueprintStoreSecurityAndBoundsChecks(check, tempRoot);
            RunControlFlowExportSecretStrippingAndInstantiationChecks(check, tempRoot);
            RunDataFlowIntegerLineageAndSlotWiringChecks(check, tempRoot);
            RunDataFlowFormat8RefIdLineageChecks(check, tempRoot);
            RunScriptBearingBlueprintChecks(check, tempRoot);
            RunScriptFidelityChecks(check, tempRoot);
            RunReviewRegressionChecks(check, tempRoot);
            await RunBackendDispatcherRpcChecksAsync(check, tempRoot, json);
            await RunBlueprintUpdatePreviewAndReapplyChecksAsync(check, tempRoot, json);
            await RunFreshInsertIsNotALocalEditChecksAsync(check, tempRoot, json);
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    private static void RunSidecarBlueprintInstanceRefChecks(Action<bool, string> check)
    {
        // Existing v1 sidecars without blueprintInstances still parse cleanly.
        var legacyV1 = """
            {
              "schemaVersion": 1,
              "packageName": "LegacyPkg",
              "seededFromDesignTime": false,
              "controlFlow": { "nodes": {}, "annotations": [] },
              "dataFlows": {},
              "eventHandlers": {},
              "scripts": {}
            }
            """;
        var parsedLegacy = VariaLayoutSerializer.ParseJson(legacyV1);
        check(parsedLegacy.SchemaVersion == 1 && parsedLegacy.BlueprintInstances is null,
            "v1 sidecar without blueprintInstances parses with SchemaVersion=1 and null BlueprintInstances");

        // Additive VariaBlueprintInstanceRef round-trips cleanly under SchemaVersion = 1.
        parsedLegacy.BlueprintInstances = new SortedDictionary<string, VariaBlueprintInstanceRef>(StringComparer.Ordinal)
        {
            ["bp_inst_1"] = new VariaBlueprintInstanceRef(
                BlueprintName: "AuditSequence",
                BlueprintVersion: "1.2.0",
                Kind: BlueprintKinds.ControlFlow,
                SlotBindings: new SortedDictionary<string, string>(StringComparer.Ordinal)
                {
                    ["connection:AuditDb"] = "Project.ConnectionManagers[ProdAudit]"
                },
                MemberIds: ["{11111111-1111-1111-1111-111111111111}"])
        };
        var written = VariaLayoutSerializer.WriteJson(parsedLegacy);
        var reparsed = VariaLayoutSerializer.ParseJson(written);
        check(reparsed.SchemaVersion == 1
            && reparsed.BlueprintInstances is not null
            && reparsed.BlueprintInstances.TryGetValue("bp_inst_1", out var refBack)
            && refBack.BlueprintName == "AuditSequence"
            && refBack.BlueprintVersion == "1.2.0"
            && refBack.Kind == BlueprintKinds.ControlFlow
            && refBack.SlotBindings?["connection:AuditDb"] == "Project.ConnectionManagers[ProdAudit]"
            && refBack.MemberIds?.Count == 1,
            "v1 sidecar round-trips additive VariaBlueprintInstanceRef cleanly");
    }

    private static void RunBlueprintStoreSecurityAndBoundsChecks(Action<bool, string> check, string tempRoot)
    {
        var solRoot = Path.Combine(tempRoot, "store-sec");
        Directory.CreateDirectory(solRoot);

        // SsisPathGuard containment & invalid folder names refused unconditionally.
        foreach (var badName in new[] { "../escape", "..\\escape", "a/b", "a\\b", "CON", "NUL.bp", ".git", "trail.", "trail ", "foo:ads" })
        {
            var threw = false;
            try { _ = BlueprintStore.ValidateBlueprintName(badName); }
            catch (SsisCoreException) { threw = true; }
            check(threw, $"BlueprintStore refuses unsafe blueprint name '{badName}'");
        }

        // UTF-8 BOM safe parsing for blueprint.json and layout.json.
        var bomDir = Path.Combine(solRoot, "blueprints", "BomSafe");
        Directory.CreateDirectory(bomDir);
        var manifestJson = """
            {
              "schemaVersion": 1,
              "name": "BomSafe",
              "description": "BOM test",
              "kind": "controlFlow",
              "version": "1.0.0",
              "slots": { "connections": [], "parameters": [], "variables": [], "inputColumns": [] },
              "graphFile": "fragment.dtsx.xml",
              "layoutFile": "layout.json",
              "nodeCount": 1,
              "edgeCount": 0
            }
            """;
        var bomBytes = Encoding.UTF8.GetPreamble().Concat(Encoding.UTF8.GetBytes(manifestJson)).ToArray();
        File.WriteAllBytes(Path.Combine(bomDir, "blueprint.json"), bomBytes);
        File.WriteAllText(Path.Combine(bomDir, "fragment.dtsx.xml"), "<VariaBlueprintFragment kind=\"controlFlow\" schemaVersion=\"1\" xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" />", Utf8NoBom);
        File.WriteAllBytes(Path.Combine(bomDir, "layout.json"), Encoding.UTF8.GetPreamble().Concat(Encoding.UTF8.GetBytes("{\"nodes\":{},\"annotations\":[]}")).ToArray());

        var loadedBom = BlueprintStore.LoadBlueprint(solRoot, "BomSafe");
        check(loadedBom.Manifest.Name == "BomSafe" && loadedBom.Manifest.Version == "1.0.0",
            "BlueprintStore strips UTF-8 BOM safely on blueprint.json and layout.json");

        // Deep JSON exceeding JsonDocumentOptions { MaxDepth = 16 } is refused.
        var deepJson = new string('[', 24) + new string(']', 24);
        var depthRefused = false;
        try { _ = BlueprintStore.ParseManifestJson(deepJson); }
        catch (SsisCoreException) { depthRefused = true; }
        check(depthRefused, "BlueprintStore refuses JSON exceeding MaxDepth = 16");

        // Oversized manifest (> 256 KiB pre-read cap) is refused.
        var bigDir = Path.Combine(solRoot, "blueprints", "TooBig");
        Directory.CreateDirectory(bigDir);
        File.WriteAllText(Path.Combine(bigDir, "blueprint.json"), new string(' ', (int)BlueprintLimits.MaxManifestBytes + 64), Utf8NoBom);
        var bigRefused = false;
        try { _ = BlueprintStore.LoadBlueprint(solRoot, "TooBig"); }
        catch (SsisCoreException) { bigRefused = true; }
        check(bigRefused, "BlueprintStore enforces pre-read 256 KiB cap on blueprint.json");

        // Escaping graphFile traversal inside blueprint.json is refused.
        var escapeDir = Path.Combine(solRoot, "blueprints", "EscapeGraph");
        Directory.CreateDirectory(escapeDir);
        var escapeManifest = manifestJson.Replace("\"BomSafe\"", "\"EscapeGraph\"").Replace("fragment.dtsx.xml", "../../secret.txt");
        File.WriteAllText(Path.Combine(escapeDir, "blueprint.json"), escapeManifest, Utf8NoBom);
        var graphEscapeRefused = false;
        try { _ = BlueprintStore.LoadBlueprint(solRoot, "EscapeGraph"); }
        catch (SsisCoreException) { graphEscapeRefused = true; }
        check(graphEscapeRefused, "BlueprintStore refuses graphFile traversal outside blueprints/<Name>/");
    }

    private static void RunControlFlowExportSecretStrippingAndInstantiationChecks(Action<bool, string> check, string tempRoot)
    {
        var solRoot = Path.Combine(tempRoot, "cf-bp");
        Directory.CreateDirectory(solRoot);

        var origConnGuid = "{AAAAAAAA-1111-2222-3333-444444444444}";
        var origConnRef = "Package.ConnectionManagers[SourceAuditDb]";
        var sqlNs = XNamespace.Get("www.microsoft.com/sqlserver/dts/tasks/sqltask");

        var sourcePkg = new DtsxPackage
        {
            ObjectName = "SourcePkg",
            DtsId = "{00000000-0000-0000-0000-000000000001}",
            RefId = "Package",
            ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
        };
        sourcePkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = origConnGuid,
            RefId = origConnRef,
            ObjectName = "SourceAuditDb",
            CreationName = "OLEDB",
            ConnectionString = "Data Source=sql01;Initial Catalog=Audit;Password=SuperSecretPassword123!;AccountKey=SecretAcctKey==;",
        });

        var execSql = new DtsxExecutable
        {
            DtsId = "{10000000-0000-0000-0000-000000000001}",
            RefId = "Package\\Audit Sequence\\Log Start",
            ObjectName = "Log Start",
            CreationName = "Microsoft.ExecuteSQLTask",
            ExecutableType = "Microsoft.ExecuteSQLTask",
            RawObjectData = new XElement(
                SsisNamespaces.Dts + "ObjectData",
                new XElement(
                    sqlNs + "SqlTaskData",
                    new XAttribute(sqlNs + "Connection", origConnGuid),
                    new XAttribute(sqlNs + "SqlStatementSource", "INSERT INTO dbo.Audit VALUES (?)"),
                    new XAttribute("ConnectionString", "Server=s1;Pwd=PlainTextPwd!;AccessToken=tok123"),
                    new XElement(SsisNamespaces.Dts + "Password", "HiddenNodePwd"),
                    new XElement("EncryptedData", new XElement("CipherValue", "BASE64CIPHERTEXT==")),
                    new XElement(sqlNs + "ParameterBinding",
                        new XAttribute(sqlNs + "ParameterName", "0"),
                        new XAttribute(sqlNs + "DtsVariableName", "$Project::BatchName")))),
        };
        execSql.PropertyExpressions.Add(new SsisPropertyExpression("SqlStatementSource", "\"EXEC dbo.Log '\" + @[$Project::BatchName] + \"'\""));
        execSql.Variables.Add(new DtsxVariable
        {
            DtsId = "{10000000-0000-0000-0000-000000000099}",
            RefId = "Package\\Audit Sequence\\Log Start.Variables[User::SecretToken]",
            ObjectName = "SecretToken",
            Namespace = "User",
            Sensitive = true,
            Value = "SHOULD_BE_STRIPPED_SENSITIVE_VAR",
            Salt = "somesalt",
            Iv = "someiv",
        });

        var errLogTask = new DtsxExecutable
        {
            DtsId = "{10000000-0000-0000-0000-000000000002}",
            RefId = "Package\\Audit Sequence.EventHandlers[OnError]\\Record Failure",
            ObjectName = "Record Failure",
            CreationName = "Microsoft.ExecuteSQLTask",
            ExecutableType = "Microsoft.ExecuteSQLTask",
            RawObjectData = new XElement(
                SsisNamespaces.Dts + "ObjectData",
                new XElement(sqlNs + "SqlTaskData", new XAttribute(sqlNs + "Connection", origConnGuid))),
        };

        var seq = new DtsxExecutable
        {
            DtsId = "{10000000-0000-0000-0000-000000000000}",
            RefId = "Package\\Audit Sequence",
            ObjectName = "Audit Sequence",
            CreationName = "STOCK:SEQUENCE",
            ExecutableType = "STOCK:SEQUENCE",
        };
        seq.Executables.Add(execSql);
        var onError = new DtsxEventHandler
        {
            DtsId = "{10000000-0000-0000-0000-000000000010}",
            RefId = "Package\\Audit Sequence.EventHandlers[OnError]",
            EventName = "OnError",
            CreationName = "OnError",
        };
        onError.Executables.Add(errLogTask);
        seq.EventHandlers.Add(onError);
        sourcePkg.Executables.Add(seq);

        var sidecar = new VariaLayoutSidecar { PackageName = "SourcePkg" };
        sidecar.ControlFlow.Nodes[seq.RefId] = new VariaNodeGeometry(100, 120, 320, 200);
        sidecar.ControlFlow.Nodes[execSql.RefId] = new VariaNodeGeometry(130, 170, 228, 64);

        var exported = BlueprintExporter.ExportControlFlow(
            sourcePkg,
            [seq.DtsId],
            new BlueprintExportOptions("AuditSequence", "Reusable audit container", "1.0.0"),
            sidecar,
            solRoot);

        // Verify unconditional secret stripping on exported fragment XML!
        var xml = exported.FragmentXml;
        check(!xml.Contains("PlainTextPwd!", StringComparison.Ordinal)
            && !xml.Contains("tok123", StringComparison.Ordinal)
            && !xml.Contains("HiddenNodePwd", StringComparison.Ordinal)
            && !xml.Contains("BASE64CIPHERTEXT==", StringComparison.Ordinal)
            && !xml.Contains("EncryptedData", StringComparison.OrdinalIgnoreCase)
            && !xml.Contains("SHOULD_BE_STRIPPED_SENSITIVE_VAR", StringComparison.Ordinal)
            && !xml.Contains("somesalt", StringComparison.Ordinal),
            "BlueprintExporter unconditionally strips plaintext credentials, Sensitive='1' values, and <EncryptedData>");

        check(exported.Manifest.Slots.Connections.Count == 1 && exported.Manifest.Slots.Connections[0].Name == "SourceAuditDb",
            "Control Flow export discovers connection manager slot");
        check(exported.Manifest.Slots.Parameters.Any(p => p.Name == "BatchName"),
            "Control Flow export discovers $Project::BatchName parameter slot");
        check(exported.Layout.Nodes[seq.RefId].X == 0 && exported.Layout.Nodes[seq.RefId].Y == 0,
            "Control Flow export normalizes layout origin to (0, 0)");

        BlueprintStore.SaveBlueprint(solRoot, exported.Manifest, exported.FragmentXml, exported.Layout, exported.EmbeddedScriptFiles);
        var loadedBp = BlueprintStore.LoadBlueprint(solRoot, "AuditSequence");

        // Instantiate into a different target package inside a container prefix with dual connection binding!
        var targetPkg = new DtsxPackage
        {
            ObjectName = "TargetPkg",
            DtsId = "{20000000-0000-0000-0000-000000000001}",
            RefId = "Package",
            ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
        };
        var targetSidecar = new VariaLayoutSidecar { PackageName = "TargetPkg" };
        var targetConnGuid = "{BBBBBBBB-9999-8888-7777-666666666666}";
        var targetConnRef = "Project.ConnectionManagers[ProdAuditDb]";
        var guidSeed = 100;
        var instOpts = new BlueprintInstantiationOptions
        {
            DropX = 240,
            DropY = 180,
            TargetPrefix = "Package\\OuterContainer",
            GuidFactory = () => new Guid(guidSeed++, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1),
            ConnectionBindings = new Dictionary<string, BlueprintConnectionBinding>(StringComparer.OrdinalIgnoreCase)
            {
                ["SourceAuditDb"] = new BlueprintConnectionBinding(targetConnGuid, targetConnRef)
            },
            ParameterBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                ["BatchName"] = "$Project::ProdBatchId"
            },
        };

        var expanded = BlueprintInstantiator.InstantiateControlFlow(targetPkg, loadedBp, instOpts, targetSidecar, solRoot);
        check(expanded.AddedExecutables.Count == 1, "Control Flow instantiation adds root sequence container");
        var addedSeq = expanded.AddedExecutables[0];
        var addedChild = addedSeq.Executables[0];
        var addedEh = addedSeq.EventHandlers[0];
        var addedEhTask = addedEh.Executables[0];

        check(addedSeq.DtsId != seq.DtsId && addedChild.DtsId != execSql.DtsId && addedEh.DtsId != onError.DtsId && addedEhTask.DtsId != errLogTask.DtsId,
            "Instantiation allocates fresh RFC-4122 {GUID} DTSIDs for containers, tasks, and nested Event Handlers");
        check(addedSeq.RefId == "Package\\OuterContainer\\Audit Sequence"
            && addedChild.RefId == "Package\\OuterContainer\\Audit Sequence\\Log Start"
            && addedEh.RefId == "Package\\OuterContainer\\Audit Sequence.EventHandlers[OnError]"
            && addedEhTask.RefId == "Package\\OuterContainer\\Audit Sequence.EventHandlers[OnError]\\Record Failure",
            "Instantiation rewrites all RefId paths including nested Event Handlers to target prefix");
        check(addedChild.RawObjectData?.ToString().Contains(targetConnGuid, StringComparison.OrdinalIgnoreCase) == true
            && addedEhTask.RawObjectData?.ToString().Contains(targetConnGuid, StringComparison.OrdinalIgnoreCase) == true,
            "Instantiation rebinds connection manager ID inside both main tasks and nested Event Handler tasks");
        check(addedChild.PropertyExpressions.Any(p => p.Expression.Contains("$Project::ProdBatchId", StringComparison.Ordinal)),
            "Instantiation rebinds parameter slot references inside expressions");
        check(targetSidecar.BlueprintInstances is not null && targetSidecar.BlueprintInstances.ContainsKey(expanded.InstanceId),
            "Instantiation records optional VariaBlueprintInstanceRef in .varia.json");

        // Verify standard .dtsx XML round-trip!
        var standardDtsxXml = DtsxSerializer.Write(targetPkg, DtsxSaveMode.CleanGit);
        var reparsedPkg = DtsxSerializer.Parse(standardDtsxXml);
        check(reparsedPkg.Executables.Count == 1 && reparsedPkg.Executables[0].EventHandlers.Count == 1,
            "Instantiated Control Flow blueprint serializes to pure standard .dtsx XML");
    }

    private static void RunDataFlowIntegerLineageAndSlotWiringChecks(Action<bool, string> check, string tempRoot)
    {
        var solRoot = Path.Combine(tempRoot, "df-int");
        Directory.CreateDirectory(solRoot);

        var origConnGuid = "{CCCCCCCC-1111-1111-1111-111111111111}";
        var origConnRef = "Package.ConnectionManagers[SrcOleDb]";

        // Source pipeline: OLE DB Source (out lineageId 10) -> Derived Column (out lineageId 20, expr #10) -> OLE DB Dest (in lineageId 20)
        var sourcePkg = new DtsxPackage { ObjectName = "SrcDfPkg", RefId = "Package" };
        sourcePkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = origConnGuid,
            RefId = origConnRef,
            ObjectName = "SrcOleDb",
            CreationName = "OLEDB",
        });

        var srcComp = new DtsxPipelineComponent
        {
            Id = "1",
            RefId = "Package\\DFT\\Src",
            Name = "Src",
            ComponentClassId = "Microsoft.OLEDBSource",
        };
        var srcOut = new DtsxComponentOutput { Id = "2", RefId = "Package\\DFT\\Src.Outputs[Out]", Name = "Out" };
        srcOut.OutputColumns.Add(new DtsxPipelineColumn { Id = "3", RefId = "Package\\DFT\\Src.Outputs[Out].Columns[CustomerName]", Name = "CustomerName", LineageId = "10", DataType = "wstr", Length = 100 });
        srcComp.Outputs.Add(srcOut);

        var derivedComp = new DtsxPipelineComponent
        {
            Id = "4",
            RefId = "Package\\DFT\\Cleanse",
            Name = "Cleanse",
            ComponentClassId = "Microsoft.DerivedColumn",
        };
        derivedComp.Properties.Add(new DtsxComponentProperty { Name = "SecretToken", State = "encrypted", Value = "ENCRYPTED_COMP_SECRET" });
        derivedComp.Properties.Add(new DtsxComponentProperty { Name = "ApiKey", Value = "PLAIN_API_KEY_999" });
        var derivedIn = new DtsxComponentInput { Id = "5", RefId = "Package\\DFT\\Cleanse.Inputs[In]", Name = "In" };
        derivedIn.InputColumns.Add(new DtsxPipelineColumn { Id = "6", RefId = "Package\\DFT\\Cleanse.Inputs[In].Columns[CustomerName]", Name = "CustomerName", CachedName = "CustomerName", LineageId = "10", DataType = "wstr", Length = 100 });
        derivedComp.Inputs.Add(derivedIn);

        var derivedOut = new DtsxComponentOutput { Id = "7", RefId = "Package\\DFT\\Cleanse.Outputs[Out]", Name = "Out", SynchronousInputId = "5" };
        var derivedOutCol = new DtsxPipelineColumn { Id = "8", RefId = "Package\\DFT\\Cleanse.Outputs[Out].Columns[UpperName]", Name = "UpperName", LineageId = "20", DataType = "wstr", Length = 100 };
        derivedOutCol.UnknownElements.Add(new XElement("properties",
            new XElement("property", new XAttribute("name", "Expression"), "UPPER(#10)")));
        derivedOut.OutputColumns.Add(derivedOutCol);
        derivedComp.Outputs.Add(derivedOut);

        var destComp = new DtsxPipelineComponent
        {
            Id = "9",
            RefId = "Package\\DFT\\Dest",
            Name = "Dest",
            ComponentClassId = "Microsoft.OLEDBDestination",
        };
        destComp.Connections.Add(new DtsxComponentConnection
        {
            Id = "11",
            RefId = "Package\\DFT\\Dest.Connections[OleDbConnection]",
            Name = "OleDbConnection",
            ConnectionManagerId = origConnGuid,
            ConnectionManagerRefId = origConnRef,
        });
        var destIn = new DtsxComponentInput { Id = "12", RefId = "Package\\DFT\\Dest.Inputs[In]", Name = "In" };
        destIn.ExternalMetadataColumns.Add(new DtsxPipelineColumn { Id = "13", RefId = "Package\\DFT\\Dest.Inputs[In].ExternalColumns[UpperName]", Name = "UpperName", DataType = "wstr", Length = 100 });
        destIn.InputColumns.Add(new DtsxPipelineColumn { Id = "14", RefId = "Package\\DFT\\Dest.Inputs[In].Columns[UpperName]", Name = "UpperName", CachedName = "UpperName", LineageId = "20", ExternalMetadataColumnId = "13", DataType = "wstr", Length = 100 });
        destComp.Inputs.Add(destIn);

        var dfTask = new DtsxExecutable
        {
            DtsId = "{30000000-0000-0000-0000-000000000001}",
            RefId = "Package\\DFT",
            ObjectName = "DFT",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline
            {
                Version = "1",
                Components = [srcComp, derivedComp, destComp],
                Paths =
                [
                    new DtsxPipelinePath { Id = "15", RefId = "Package\\DFT.Paths[P1]", Name = "P1", StartId = "2", EndId = "5" },
                    new DtsxPipelinePath { Id = "16", RefId = "Package\\DFT.Paths[P2]", Name = "P2", StartId = "7", EndId = "12" },
                ],
            }
        };
        sourcePkg.Executables.Add(dfTask);

        // Export ONLY [Cleanse, Dest] (leaving Src outside so CustomerName lineageId=10 becomes an inputColumns slot!).
        var exported = BlueprintExporter.ExportDataFlow(
            sourcePkg,
            dfTask,
            [derivedComp.RefId, destComp.RefId],
            new BlueprintExportOptions("CleanseAndLoad", "Cleanse customer name and load", "1.0.0"),
            sidecar: null,
            solutionRoot: solRoot);

        check(!exported.FragmentXml.Contains("ENCRYPTED_COMP_SECRET", StringComparison.Ordinal)
            && !exported.FragmentXml.Contains("PLAIN_API_KEY_999", StringComparison.Ordinal),
            "Data Flow export strips state='encrypted' and plaintext credential properties");
        check(exported.Manifest.Slots.InputColumns.Count == 1
            && exported.Manifest.Slots.InputColumns[0].Name == "CustomerName"
            && exported.Manifest.Slots.InputColumns[0].OriginalLineageId == "10",
            "Data Flow export detects external upstream inputColumns slot (CustomerName, lineageId 10)");
        check(exported.Manifest.Slots.Connections.Count == 1 && exported.Manifest.Slots.Connections[0].Name == "SrcOleDb",
            "Data Flow export detects component connection slot");

        BlueprintStore.SaveBlueprint(solRoot, exported.Manifest, exported.FragmentXml, exported.Layout);
        var loaded = BlueprintStore.LoadBlueprint(solRoot, "CleanseAndLoad");

        // Target pipeline already has numeric IDs up to 500 and upstream output column lineageId = 450!
        var targetPkg = new DtsxPackage { ObjectName = "TargetDfPkg", RefId = "Package" };
        var upstreamSrc = new DtsxPipelineComponent
        {
            Id = "400",
            RefId = "Package\\TargetDFT\\UpstreamSrc",
            Name = "UpstreamSrc",
            ComponentClassId = "Microsoft.OLEDBSource",
        };
        var upOut = new DtsxComponentOutput { Id = "401", RefId = "Package\\TargetDFT\\UpstreamSrc.Outputs[Out]", Name = "Out" };
        upOut.OutputColumns.Add(new DtsxPipelineColumn { Id = "402", RefId = "Package\\TargetDFT\\UpstreamSrc.Outputs[Out].Columns[FullName]", Name = "FullName", LineageId = "450", DataType = "wstr", Length = 120 });
        upstreamSrc.Outputs.Add(upOut);

        var targetDft = new DtsxExecutable
        {
            DtsId = "{40000000-0000-0000-0000-000000000001}",
            RefId = "Package\\TargetDFT",
            ObjectName = "TargetDFT",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline
            {
                Version = "1",
                Components = [upstreamSrc],
            }
        };
        targetPkg.Executables.Add(targetDft);

        var targetConnGuid = "{DDDDDDDD-2222-3333-4444-555555555555}";
        var targetConnRef = "Project.ConnectionManagers[ProdDw]";
        var result = BlueprintInstantiator.InstantiateDataFlow(
            targetPkg,
            targetDft,
            loaded,
            new BlueprintInstantiationOptions
            {
                DropX = 300,
                DropY = 100,
                ConnectionBindings = new Dictionary<string, BlueprintConnectionBinding>(StringComparer.OrdinalIgnoreCase)
                {
                    ["SrcOleDb"] = new BlueprintConnectionBinding(targetConnGuid, targetConnRef)
                },
                InputColumnBindings = new Dictionary<string, BlueprintInputColumnBinding>(StringComparer.OrdinalIgnoreCase)
                {
                    ["CustomerName"] = new BlueprintInputColumnBinding(
                        UpstreamComponentId: "400",
                        UpstreamOutputId: "401",
                        LineageId: "450",
                        ColumnName: "FullName",
                        DataType: "wstr",
                        Length: 120)
                },
            });

        var newCleanse = result.AddedComponents.First(c => c.Name == "Cleanse");
        var newDest = result.AddedComponents.First(c => c.Name == "Dest");

        var newUpperLineage = newCleanse.Outputs[0].OutputColumns[0].LineageId;
        check(int.TryParse(newUpperLineage, out var newLidInt) && newLidInt > 450,
            $"Integer lineageId remapped above max existing lineageId (got {newUpperLineage})");
        check(newCleanse.Inputs[0].InputColumns[0].LineageId == "450"
            && newCleanse.Inputs[0].InputColumns[0].CachedName == "FullName",
            "inputColumns slot rewired to selected upstream lineageId=450 (FullName)");
        check(newCleanse.Outputs[0].SynchronousInputId == newCleanse.Inputs[0].Id,
            "SynchronousInputId remapped to newly allocated Cleanse input ID");
        check(newCleanse.Outputs[0].OutputColumns[0].UnknownElements[0].Element("property")?.Value == "UPPER(#450)",
            "Integer expression reference #10 remapped cleanly to #450");
        check(newDest.Inputs[0].InputColumns[0].LineageId == newUpperLineage,
            "Downstream Dest InputColumn.LineageId matches remapped Cleanse OutputColumn.LineageId");
        check(newDest.Inputs[0].InputColumns[0].ExternalMetadataColumnId == newDest.Inputs[0].ExternalMetadataColumns[0].Id,
            "ExternalMetadataColumnId remapped to newly allocated ExternalMetadataColumn ID");
        check(newDest.Connections[0].ConnectionManagerId == targetConnGuid
            && newDest.Connections[0].ConnectionManagerRefId == targetConnRef,
            "Data Flow component rebinds BOTH ConnectionManagerID and ConnectionManagerRefId");
        check(result.AddedPaths.Any(p => p.StartId == "401" && p.EndId == newCleanse.Inputs[0].Id)
            && result.AddedPaths.Any(p => p.StartId == newCleanse.Outputs[0].Id && p.EndId == newDest.Inputs[0].Id),
            "Data Flow instantiation remaps internal path and auto-wires incoming path from upstream output");

        // Lineage analysis on expanded pipeline should have zero broken lineage or path errors!
        var lineage = DataFlowLineageEngine.Analyze(targetDft.DataFlow!);
        check(!lineage.Diagnostics.Any(d => d.Severity == DataFlowDiagnosticSeverity.Error),
            "Expanded integer-lineage Data Flow passes DataFlowLineageEngine with zero errors");
    }

    private static void RunDataFlowFormat8RefIdLineageChecks(Action<bool, string> check, string tempRoot)
    {
        var solRoot = Path.Combine(tempRoot, "df-fmt8");
        Directory.CreateDirectory(solRoot);

        // Format-8 SQL Server 2019-2025 RefId-style string lineageIds + #{...} expressions!
        var srcPkg = new DtsxPackage { ObjectName = "Fmt8Src", RefId = "Package" };
        var deriv = new DtsxPipelineComponent
        {
            Id = "Package\\OldDFT\\Hash",
            RefId = "Package\\OldDFT\\Hash",
            Name = "Hash",
            ComponentClassId = "Microsoft.DerivedColumn",
        };
        var derivIn = new DtsxComponentInput { Id = "Package\\OldDFT\\Hash.Inputs[In]", RefId = "Package\\OldDFT\\Hash.Inputs[In]", Name = "In" };
        derivIn.InputColumns.Add(new DtsxPipelineColumn
        {
            Id = "Package\\OldDFT\\Hash.Inputs[In].Columns[Email]",
            RefId = "Package\\OldDFT\\Hash.Inputs[In].Columns[Email]",
            Name = "Email",
            CachedName = "Email",
            LineageId = "Package\\OldDFT\\Src.Outputs[Out].Columns[Email]",
            DataType = "wstr",
            Length = 200,
        });
        deriv.Inputs.Add(derivIn);

        var derivOut = new DtsxComponentOutput
        {
            Id = "Package\\OldDFT\\Hash.Outputs[Out]",
            RefId = "Package\\OldDFT\\Hash.Outputs[Out]",
            Name = "Out",
            SynchronousInputId = "Package\\OldDFT\\Hash.Inputs[In]",
        };
        var outCol = new DtsxPipelineColumn
        {
            Id = "Package\\OldDFT\\Hash.Outputs[Out].Columns[NormEmail]",
            RefId = "Package\\OldDFT\\Hash.Outputs[Out].Columns[NormEmail]",
            Name = "NormEmail",
            LineageId = "Package\\OldDFT\\Hash.Outputs[Out].Columns[NormEmail]",
            DataType = "wstr",
            Length = 200,
        };
        outCol.UnknownElements.Add(new XElement("properties",
            new XElement("property", new XAttribute("name", "Expression"), "LOWER(#{Package\\OldDFT\\Src.Outputs[Out].Columns[Email]})")));
        derivOut.OutputColumns.Add(outCol);
        deriv.Outputs.Add(derivOut);

        var conv = new DtsxPipelineComponent
        {
            Id = "Package\\OldDFT\\Cast",
            RefId = "Package\\OldDFT\\Cast",
            Name = "Cast",
            ComponentClassId = "Microsoft.DataConvert",
        };
        var convIn = new DtsxComponentInput { Id = "Package\\OldDFT\\Cast.Inputs[In]", RefId = "Package\\OldDFT\\Cast.Inputs[In]", Name = "In" };
        convIn.InputColumns.Add(new DtsxPipelineColumn
        {
            Id = "Package\\OldDFT\\Cast.Inputs[In].Columns[NormEmail]",
            RefId = "Package\\OldDFT\\Cast.Inputs[In].Columns[NormEmail]",
            Name = "NormEmail",
            CachedName = "NormEmail",
            LineageId = "Package\\OldDFT\\Hash.Outputs[Out].Columns[NormEmail]",
            DataType = "wstr",
            Length = 200,
        });
        conv.Inputs.Add(convIn);
        var convOut = new DtsxComponentOutput
        {
            Id = "Package\\OldDFT\\Cast.Outputs[Out]",
            RefId = "Package\\OldDFT\\Cast.Outputs[Out]",
            Name = "Out",
            SynchronousInputId = "Package\\OldDFT\\Cast.Inputs[In]",
        };
        var convOutCol = new DtsxPipelineColumn
        {
            Id = "Package\\OldDFT\\Cast.Outputs[Out].Columns[NormEmailAnsi]",
            RefId = "Package\\OldDFT\\Cast.Outputs[Out].Columns[NormEmailAnsi]",
            Name = "NormEmailAnsi",
            LineageId = "Package\\OldDFT\\Cast.Outputs[Out].Columns[NormEmailAnsi]",
            DataType = "str",
            Length = 200,
        };
        convOutCol.UnknownElements.Add(new XElement("properties",
            new XElement("property", new XAttribute("name", "SourceInputColumnLineageID"), "#{Package\\OldDFT\\Hash.Outputs[Out].Columns[NormEmail]}")));
        convOut.OutputColumns.Add(convOutCol);
        conv.Outputs.Add(convOut);

        var srcDft = new DtsxExecutable
        {
            DtsId = "{50000000-0000-0000-0000-000000000001}",
            RefId = "Package\\OldDFT",
            ObjectName = "OldDFT",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline
            {
                Version = "1",
                Components = [deriv, conv],
                Paths =
                [
                    new DtsxPipelinePath
                    {
                        Id = "Package\\OldDFT.Paths[HashToCast]",
                        RefId = "Package\\OldDFT.Paths[HashToCast]",
                        Name = "HashToCast",
                        StartId = "Package\\OldDFT\\Hash.Outputs[Out]",
                        EndId = "Package\\OldDFT\\Cast.Inputs[In]",
                    }
                ],
            }
        };
        srcPkg.Executables.Add(srcDft);

        var exported = BlueprintExporter.ExportDataFlow(srcPkg, srcDft, [deriv.RefId, conv.RefId], new BlueprintExportOptions("Format8EmailFlow"));
        BlueprintStore.SaveBlueprint(solRoot, exported.Manifest, exported.FragmentXml, exported.Layout);
        var loaded = BlueprintStore.LoadBlueprint(solRoot, "Format8EmailFlow");

        // Target pipeline uses Format-8 RefId-style lineageId
        var targetPkg = new DtsxPackage { ObjectName = "Fmt8Dst", RefId = "Package" };
        var upSrc = new DtsxPipelineComponent
        {
            Id = "Package\\NewDFT\\Contacts",
            RefId = "Package\\NewDFT\\Contacts",
            Name = "Contacts",
            ComponentClassId = "Microsoft.OLEDBSource",
        };
        var upOut = new DtsxComponentOutput { Id = "Package\\NewDFT\\Contacts.Outputs[Out]", RefId = "Package\\NewDFT\\Contacts.Outputs[Out]", Name = "Out" };
        var upLid = "Package\\NewDFT\\Contacts.Outputs[Out].Columns[WorkEmail]";
        upOut.OutputColumns.Add(new DtsxPipelineColumn { Id = upLid, RefId = upLid, Name = "WorkEmail", LineageId = upLid, DataType = "wstr", Length = 200 });
        upSrc.Outputs.Add(upOut);

        var targetDft = new DtsxExecutable
        {
            DtsId = "{60000000-0000-0000-0000-000000000001}",
            RefId = "Package\\NewDFT",
            ObjectName = "NewDFT",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline { Version = "1", Components = [upSrc] }
        };
        targetPkg.Executables.Add(targetDft);

        var expanded = BlueprintInstantiator.InstantiateDataFlow(
            targetPkg,
            targetDft,
            loaded,
            new BlueprintInstantiationOptions
            {
                InputColumnBindings = new Dictionary<string, BlueprintInputColumnBinding>(StringComparer.OrdinalIgnoreCase)
                {
                    ["Email"] = new BlueprintInputColumnBinding(
                        UpstreamComponentId: upSrc.RefId,
                        UpstreamOutputId: upOut.RefId,
                        LineageId: upLid,
                        ColumnName: "WorkEmail",
                        DataType: "wstr",
                        Length: 200)
                }
            });

        var newHash = expanded.AddedComponents.First(c => c.Name == "Hash");
        var newCast = expanded.AddedComponents.First(c => c.Name == "Cast");
        var expectedHashOutLid = "Package\\NewDFT\\Hash.Outputs[Out].Columns[NormEmail]";

        check(newHash.Outputs[0].OutputColumns[0].LineageId == expectedHashOutLid,
            "Format-8 RefId-style OutputColumn.LineageId rewritten to target DFT prefix");
        check(newHash.Outputs[0].OutputColumns[0].UnknownElements[0].Element("property")?.Value == $"LOWER(#{{{upLid}}})",
            "Format-8 #{...} expression reference remapped to bound upstream Format-8 lineageId");
        check(newCast.Inputs[0].InputColumns[0].LineageId == expectedHashOutLid,
            "Format-8 downstream InputColumn.LineageId matches remapped Hash output lineageId");
        check(newCast.Outputs[0].OutputColumns[0].UnknownElements[0].Element("property")?.Value == $"#{{{expectedHashOutLid}}}",
            "Format-8 SourceInputColumnLineageID #{...} remapped cleanly to new Hash output lineageId");
        check(newHash.Outputs[0].SynchronousInputId == "Package\\NewDFT\\Hash.Inputs[In]",
            "Format-8 SynchronousInputId rewritten to target DFT prefix");
        check(expanded.AddedPaths.Any(p => p.StartId == "Package\\NewDFT\\Hash.Outputs[Out]" && p.EndId == "Package\\NewDFT\\Cast.Inputs[In]"),
            "Format-8 internal Path StartId/EndId rewritten to target DFT prefix");

        var lineage = DataFlowLineageEngine.Analyze(targetDft.DataFlow!);
        check(!lineage.Diagnostics.Any(d => d.Severity == DataFlowDiagnosticSeverity.Error),
            "Expanded Format-8 RefId-lineage Data Flow passes DataFlowLineageEngine with zero errors");
    }

    private static void RunScriptBearingBlueprintChecks(Action<bool, string> check, string tempRoot)
    {
        var solRoot = Path.Combine(tempRoot, "script-bp");
        Directory.CreateDirectory(solRoot);

        // Create a shared script folder under shared-scripts/AuditHash/
        var sharedDir = Path.Combine(solRoot, "shared-scripts", "AuditHash");
        Directory.CreateDirectory(sharedDir);
        File.WriteAllText(Path.Combine(sharedDir, "ScriptMain.cs"), "namespace Varia.SharedScripts.AuditHash { public class AuditHash { public void Execute() {} } }\n", Utf8NoBom);
        File.WriteAllText(Path.Combine(sharedDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(new SsisScriptManifest
        {
            Kind = "scriptTask",
            VstaProjectName = null,
            IsShared = true,
            Language = "CSharp",
            Tier = "tierA",
        }), Utf8NoBom);

        // Source package with TWO Script Tasks: one linked to shared-scripts/AuditHash, one embedded!
        var srcPkg = new DtsxPackage { ObjectName = "ScriptSrcPkg", RefId = "Package" };
        var linkedVsta = "ST_11111111111111111111111111111111";
        var embeddedVsta = "ST_22222222222222222222222222222222";

        var linkedTask = CreateScriptTask("{70000000-0000-0000-0000-000000000001}", "Package\\Linked Hash", "Linked Hash", linkedVsta, "// linked");
        var embeddedTask = CreateScriptTask("{70000000-0000-0000-0000-000000000002}", "Package\\Local Custom", "Local Custom", embeddedVsta, "// embedded custom code");
        srcPkg.Executables.Add(linkedTask);
        srcPkg.Executables.Add(embeddedTask);

        var srcSidecar = new VariaLayoutSidecar { PackageName = "ScriptSrcPkg" };
        srcSidecar.Scripts[linkedTask.DtsId] = new VariaScriptBinding("scriptTask", linkedTask.DtsId, linkedVsta, "shared-scripts/AuditHash", IsLinked: true);

        var exported = BlueprintExporter.ExportControlFlow(
            srcPkg,
            [linkedTask.DtsId, embeddedTask.DtsId],
            new BlueprintExportOptions("ScriptPair"),
            srcSidecar,
            solRoot);

        check(exported.Manifest.Scripts is { Count: 2 }
            && exported.Manifest.Scripts.Any(s => s.SharedSourcePath == "shared-scripts/AuditHash")
            && exported.Manifest.Scripts.Any(s => s.SharedSourcePath is null && !string.IsNullOrEmpty(s.EmbeddedFolder)),
            "Script-bearing blueprint export distinguishes linked shared-scripts/ from embedded scripts");

        BlueprintStore.SaveBlueprint(solRoot, exported.Manifest, exported.FragmentXml, exported.Layout, exported.EmbeddedScriptFiles);
        var loaded = BlueprintStore.LoadBlueprint(solRoot, "ScriptPair");

        // Instantiate TWICE into target package and verify zero VSTAProjectName collisions!
        var targetPkg = new DtsxPackage { ObjectName = "TargetScriptPkg", RefId = "Package" };
        var targetSidecar = new VariaLayoutSidecar { PackageName = "TargetScriptPkg" };

        var r1 = BlueprintInstantiator.InstantiateControlFlow(targetPkg, loaded, new BlueprintInstantiationOptions(), targetSidecar, solRoot);
        var r2 = BlueprintInstantiator.InstantiateControlFlow(targetPkg, loaded, new BlueprintInstantiationOptions(), targetSidecar, solRoot);

        var vstaNames = targetPkg.Executables.Select(e => ScriptTaskProjectCodec.Read(e).ProjectName).ToList();
        check(vstaNames.Count == 4 && vstaNames.Distinct(StringComparer.OrdinalIgnoreCase).Count() == 4
            && vstaNames.All(n => n.StartsWith("ST_", StringComparison.Ordinal) && n != linkedVsta && n != embeddedVsta),
            "Repeated instantiation allocates 4 distinct fresh ST_<guid> VSTAProjectNames with zero collisions");

        var linkedBindings = targetSidecar.Scripts.Values.Where(b => b.IsLinked == true && b.SourcePath == "shared-scripts/AuditHash").ToList();
        var localBindings = targetSidecar.Scripts.Values.Where(b => b.IsLinked == false && b.SourcePath.StartsWith("scripts/", StringComparison.Ordinal)).ToList();
        check(linkedBindings.Count == 2 && localBindings.Count == 2,
            "Script-bearing instantiation creates linked .varia.json bindings for shared scripts and distinct local copies for embedded scripts");
        check(localBindings[0].SourcePath != localBindings[1].SourcePath
            && File.Exists(Path.Combine(solRoot, localBindings[0].SourcePath.Replace('/', Path.DirectorySeparatorChar), SsisScriptManifest.FileName))
            && File.Exists(Path.Combine(solRoot, localBindings[1].SourcePath.Replace('/', Path.DirectorySeparatorChar), SsisScriptManifest.FileName)),
            "Embedded blueprint scripts scaffold separate collision-safe local folders with varia.script.json");
        check(r1.InstanceId != r2.InstanceId && targetSidecar.BlueprintInstances?.Count == 2,
            "Repeated instantiations record distinct VariaBlueprintInstanceRef entries");
    }

    private static async Task RunBackendDispatcherRpcChecksAsync(Action<bool, string> check, string tempRoot, JsonSerializerOptions json)
    {
        var solRoot = Path.Combine(tempRoot, "rpc-bp");
        Directory.CreateDirectory(solRoot);
        var pkgPath = Path.Combine(solRoot, "Main.dtsx");

        var pkg = new DtsxPackage
        {
            ObjectName = "Main",
            DtsId = "{80000000-0000-0000-0000-000000000001}",
            RefId = "Package",
            ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
        };
        var task = new DtsxExecutable
        {
            DtsId = "{80000000-0000-0000-0000-000000000002}",
            RefId = "Package\\Prepare Staging",
            ObjectName = "Prepare Staging",
            CreationName = "Microsoft.ExecuteSQLTask",
        };
        pkg.Executables.Add(task);
        File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), Utf8NoBom);

        // Create a shared script for insertSharedScript RPC check
        var sharedDir = Path.Combine(solRoot, "shared-scripts", "SharedAudit");
        Directory.CreateDirectory(sharedDir);
        File.WriteAllText(Path.Combine(sharedDir, "ScriptMain.cs"), "public class SharedAudit { public void Execute() {} }\n", Utf8NoBom);
        File.WriteAllText(Path.Combine(sharedDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(new SsisScriptManifest
        {
            Kind = "scriptTask",
            IsShared = true,
            VstaProjectName = null,
            Language = "CSharp",
            Tier = "tierA",
        }), Utf8NoBom);

        using var dispatcher = new SsisStudioDispatcher();

        // 1. Save blueprint via RPC
        var saveArgs = JsonSerializer.SerializeToElement(new SsisStudioBlueprintsSaveArgs(
            RootPath: solRoot,
            PackagePath: pkgPath,
            Kind: BlueprintKinds.ControlFlow,
            Name: "StagingStep",
            SelectedIds: [task.DtsId],
            Description: "Prepare staging table",
            Version: "1.0.0"), json);
        var saveRes = (SsisStudioBlueprintsSaveResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.save", saveArgs, json, CancellationToken.None);
        check(saveRes.Saved && saveRes.Blueprint.Name == "StagingStep" && saveRes.Blueprint.NodeCount == 1,
            "ssisStudio.blueprints.save creates blueprint under blueprints/StagingStep/");

        // 2. List & Get blueprints via RPC
        var listArgs = JsonSerializer.SerializeToElement(new SsisStudioBlueprintsListArgs(solRoot), json);
        var listRes = (SsisStudioBlueprintsListResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.list", listArgs, json, CancellationToken.None);
        check(listRes.Blueprints.Count == 1 && listRes.Blueprints[0].Name == "StagingStep",
            "ssisStudio.blueprints.list returns saved blueprint");

        var getArgs = JsonSerializer.SerializeToElement(new SsisStudioBlueprintsGetArgs(solRoot, "StagingStep"), json);
        var getRes = (SsisStudioBlueprintsGetResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.get", getArgs, json, CancellationToken.None);
        check(getRes.Blueprint.Name == "StagingStep" && getRes.Blueprint.Kind == BlueprintKinds.ControlFlow,
            "ssisStudio.blueprints.get loads blueprint manifest and layout");

        // 3. Instantiate via RPC (does NOT mutate Main.dtsx on disk, returns ready-to-merge DTOs!)
        var beforeDiskXml = File.ReadAllText(pkgPath);
        var instArgs = JsonSerializer.SerializeToElement(new SsisStudioBlueprintsInstantiateArgs(
            RootPath: solRoot,
            PackagePath: pkgPath,
            BlueprintName: "StagingStep",
            DropX: 120,
            DropY: 80), json);
        var instRes = (SsisStudioBlueprintsInstantiateResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.instantiate", instArgs, json, CancellationToken.None);
        var afterDiskXml = File.ReadAllText(pkgPath);
        check(instRes.AddedExecutables is { Count: 1 }
            && instRes.AddedExecutables[0].DtsId != task.DtsId
            && instRes.AddedExecutables[0].ObjectName == "Prepare Staging 2"
            && beforeDiskXml == afterDiskXml,
            "ssisStudio.blueprints.instantiate returns collision-safe DTOs without prematurely mutating .dtsx on disk");

        // 4. insertSharedScript in BOTH linked and copy modes via RPC
        var insertLinkedArgs = JsonSerializer.SerializeToElement(new SsisStudioInsertSharedScriptArgs(
            RootPath: solRoot,
            PackagePath: pkgPath,
            Kind: "scriptTask",
            SharedSourcePath: "shared-scripts/SharedAudit",
            Mode: "linked",
            DisplayName: "SharedAudit"), json);
        var linkedRes = (SsisStudioInsertSharedScriptResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.insertSharedScript", insertLinkedArgs, json, CancellationToken.None);
        check(linkedRes.IsLinked && linkedRes.SourcePath == "shared-scripts/SharedAudit" && linkedRes.VstaProjectName.StartsWith("ST_", StringComparison.Ordinal),
            "ssisStudio.blueprints.insertSharedScript (linked) binds shared-scripts/ with fresh ST_ VSTAProjectName");

        var insertCopyArgs = JsonSerializer.SerializeToElement(new SsisStudioInsertSharedScriptArgs(
            RootPath: solRoot,
            PackagePath: pkgPath,
            Kind: "scriptTask",
            SharedSourcePath: "shared-scripts/SharedAudit",
            Mode: "copy",
            DisplayName: "SharedAuditCopy"), json);
        var copyRes = (SsisStudioInsertSharedScriptResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.insertSharedScript", insertCopyArgs, json, CancellationToken.None);
        check(!copyRes.IsLinked
            && copyRes.SourcePath.StartsWith("scripts/", StringComparison.Ordinal)
            && copyRes.VstaProjectName != linkedRes.VstaProjectName
            && File.Exists(Path.Combine(solRoot, copyRes.SourcePath.Replace('/', Path.DirectorySeparatorChar), SsisScriptManifest.FileName)),
            "ssisStudio.blueprints.insertSharedScript (copy) scaffolds local folder copy with distinct VSTAProjectName");

        // 4b. Duplicate Data Flow Shared Script Component insertion creates collision-free TargetId & preserves both bindings
        var sharedCompDir = Path.Combine(solRoot, "shared-scripts", "SharedComp");
        Directory.CreateDirectory(sharedCompDir);
        File.WriteAllText(Path.Combine(sharedCompDir, "main.cs"), "public class ScriptMain {}\n", Utf8NoBom);
        File.WriteAllText(Path.Combine(sharedCompDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(new SsisScriptManifest
        {
            Kind = "scriptComponent",
            IsShared = true,
            VstaProjectName = null,
            Language = "CSharp",
            Tier = "tierA",
        }), Utf8NoBom);

        var dfInsert1 = (SsisStudioInsertSharedScriptResult)await dispatcher.DispatchAsync(
            "ssisStudio.blueprints.insertSharedScript",
            JsonSerializer.SerializeToElement(new SsisStudioInsertSharedScriptArgs(
                RootPath: solRoot,
                PackagePath: pkgPath,
                Kind: "scriptComponent",
                SharedSourcePath: "shared-scripts/SharedComp",
                Mode: "linked",
                DisplayName: "SharedComp",
                TargetPrefix: "Package\\Load Data"), json),
            json,
            CancellationToken.None);
        var dfInsert2 = (SsisStudioInsertSharedScriptResult)await dispatcher.DispatchAsync(
            "ssisStudio.blueprints.insertSharedScript",
            JsonSerializer.SerializeToElement(new SsisStudioInsertSharedScriptArgs(
                RootPath: solRoot,
                PackagePath: pkgPath,
                Kind: "scriptComponent",
                SharedSourcePath: "shared-scripts/SharedComp",
                Mode: "linked",
                DisplayName: "SharedComp",
                TargetPrefix: "Package\\Load Data"), json),
            json,
            CancellationToken.None);
        var savedSidecar = VariaLayoutSerializer.LoadOrSeedFile(solRoot, pkgPath, pkg, persistIfSeeded: false);
        check(dfInsert1.DisplayName == "SharedComp"
            && dfInsert2.DisplayName == "SharedComp 2"
            && dfInsert1.TargetId != dfInsert2.TargetId
            && dfInsert1.VstaProjectName != dfInsert2.VstaProjectName
            && savedSidecar.Scripts.ContainsKey(dfInsert1.TargetId)
            && savedSidecar.Scripts.ContainsKey(dfInsert2.TargetId)
            && savedSidecar.Scripts[dfInsert1.TargetId].ProjectName == dfInsert1.VstaProjectName
            && savedSidecar.Scripts[dfInsert2.TargetId].ProjectName == dfInsert2.VstaProjectName,
            "Duplicate Data Flow Shared Script Component insertion deduplicates targetId and preserves both .varia.json bindings");

        // 5. Delete blueprint via RPC
        var delArgs = JsonSerializer.SerializeToElement(new SsisStudioBlueprintsDeleteArgs(solRoot, "StagingStep"), json);
        var delRes = (SsisStudioBlueprintsDeleteResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.delete", delArgs, json, CancellationToken.None);
        check(delRes.Deleted && BlueprintStore.ListBlueprints(solRoot).Count == 0,
            "ssisStudio.blueprints.delete removes blueprint cleanly");
    }

    private static void RunReviewRegressionChecks(Action<bool, string> check, string tempRoot)
    {
        var solRoot = Path.Combine(tempRoot, "review-regressions");
        Directory.CreateDirectory(solRoot);

        // 1. Quote-aware connection-string secret stripping (spaced '=', Secret=/UserSecret=, quoted ';'-bearing ApiKey / Client Secret)
        var secretPkg = new DtsxPackage
        {
            ObjectName = "SecretRegressionPkg",
            DtsId = "{91000000-0000-0000-0000-000000000001}",
            RefId = "Package",
        };
        var secretTask = new DtsxExecutable
        {
            DtsId = "{91000000-0000-0000-0000-000000000002}",
            RefId = "Package\\SecretEdgeTask",
            ObjectName = "SecretEdgeTask",
            CreationName = "Microsoft.ExecuteSQLTask",
        };
        secretTask.Variables.Add(new DtsxVariable
        {
            Namespace = "User",
            ObjectName = "ConnSpaced",
            DtsId = "{91000000-0000-0000-0000-000000000003}",
            Value = "Server=sql01; Password = SpacedSecret99; Database=Sales;",
        });
        secretTask.Variables.Add(new DtsxVariable
        {
            Namespace = "User",
            ObjectName = "ConnQuotedSemi",
            DtsId = "{91000000-0000-0000-0000-000000000004}",
            Value = "Server=sql01;ApiKey='part1;part2';Client Secret=\"chunkA;chunkB\";Secret=BareSecret1;UserSecret=BareSecret2;Database=Sales;",
        });
        secretPkg.Executables.Add(secretTask);

        var secretExport = BlueprintExporter.ExportControlFlow(
            secretPkg,
            [secretTask.DtsId],
            new BlueprintExportOptions("SecretEdgeCases", "Quote-aware secret stripping regression", "1.0.0"));

        check(!secretExport.FragmentXml.Contains("SpacedSecret99", StringComparison.Ordinal)
            && !secretExport.FragmentXml.Contains("part1", StringComparison.Ordinal)
            && !secretExport.FragmentXml.Contains("part2", StringComparison.Ordinal)
            && !secretExport.FragmentXml.Contains("chunkA", StringComparison.Ordinal)
            && !secretExport.FragmentXml.Contains("chunkB", StringComparison.Ordinal)
            && !secretExport.FragmentXml.Contains("BareSecret1", StringComparison.Ordinal)
            && !secretExport.FragmentXml.Contains("BareSecret2", StringComparison.Ordinal)
            && secretExport.FragmentXml.Contains("Server=sql01", StringComparison.Ordinal)
            && secretExport.FragmentXml.Contains("Database=Sales", StringComparison.Ordinal),
            "BlueprintExporter strips spaced '=', Secret=/UserSecret=, and quoted ';'-bearing ApiKey/Client Secret without leaking fragments");

        // 2. Single-pass token-boundary parameter/variable rebinding (prefix-sharing + swapped bindings)
        //    AND colliding $Project::BatchId vs $Package::BatchId slot disambiguation
        var rebindPkg = new DtsxPackage
        {
            ObjectName = "RebindRegressionPkg",
            DtsId = "{92000000-0000-0000-0000-000000000001}",
            RefId = "Package",
        };
        var rebindTask = new DtsxExecutable
        {
            DtsId = "{92000000-0000-0000-0000-000000000002}",
            RefId = "Package\\RebindTask",
            ObjectName = "RebindTask",
            CreationName = "Microsoft.ExecuteSQLTask",
        };
        rebindTask.PropertyExpressions.Add(new SsisPropertyExpression(
            "SqlStatementSource",
            "\"EXEC p \" + @[User::Id] + \" \" + @[User::IdempotencyKey] + \" \" + @[$Project::Env] + \" \" + @[$Project::EnvName] + \" \" + @[User::A] + \" \" + @[User::B] + \" \" + @[$Project::BatchId] + \" \" + @[$Package::BatchId]"));
        rebindTask.PropertyExpressions.Add(new SsisPropertyExpression("Description", "User::Id,User::IdempotencyKey"));
        rebindPkg.Executables.Add(rebindTask);

        var rebindExport = BlueprintExporter.ExportControlFlow(
            rebindPkg,
            [rebindTask.DtsId],
            new BlueprintExportOptions("RebindEdgeCases", "Boundary, swap, and param collision regression", "1.0.0"));

        var paramNames = rebindExport.Manifest.Slots.Parameters.Select(p => p.Name).ToList();
        check(paramNames.Count == paramNames.Distinct(StringComparer.OrdinalIgnoreCase).Count()
            && paramNames.Contains("$Project::BatchId", StringComparer.OrdinalIgnoreCase)
            && paramNames.Contains("$Package::BatchId", StringComparer.OrdinalIgnoreCase),
            "BlueprintExporter disambiguates colliding $Project::BatchId and $Package::BatchId parameter slot names");

        BlueprintStore.SaveBlueprint(solRoot, rebindExport.Manifest, rebindExport.FragmentXml, rebindExport.Layout);
        var loadedRebind = BlueprintStore.LoadBlueprint(solRoot, "RebindEdgeCases");

        var targetPkg = new DtsxPackage { ObjectName = "TargetRebindPkg", RefId = "Package" };
        var inst = BlueprintInstantiator.InstantiateControlFlow(
            targetPkg,
            loadedRebind,
            new BlueprintInstantiationOptions
            {
                ParameterBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                {
                    ["Env"] = "$Project::TargetEnv",
                    ["EnvName"] = "$Project::EnvName",
                    ["$Project::BatchId"] = "$Project::GlobalBatch",
                    ["$Package::BatchId"] = "$Package::LocalBatch",
                },
                VariableBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                {
                    ["Id"] = "User::OrderId",
                    ["A"] = "User::B",
                    ["B"] = "User::A",
                },
            });

        var expr = inst.AddedExecutables[0].PropertyExpressions.First(e => e.Name == "SqlStatementSource").Expression;
        var descExpr = inst.AddedExecutables[0].PropertyExpressions.First(e => e.Name == "Description").Expression;
        check(expr.Contains("@[User::OrderId] + \" \" + @[User::IdempotencyKey]", StringComparison.Ordinal)
            && expr.Contains("@[$Project::TargetEnv] + \" \" + @[$Project::EnvName]", StringComparison.Ordinal)
            && descExpr == "User::OrderId,User::IdempotencyKey",
            "BlueprintInstantiator rebinds User::Id and $Project::Env on whole identifier boundaries without corrupting prefix-sharing names");
        check(expr.Contains("@[User::B] + \" \" + @[User::A]", StringComparison.Ordinal),
            "BlueprintInstantiator performs single-pass swapped variable rebinding (User::A <-> User::B) without cascading clobber");
        check(expr.Contains("@[$Project::GlobalBatch] + \" \" + @[$Package::LocalBatch]", StringComparison.Ordinal),
            "BlueprintInstantiator binds disambiguated $Project::BatchId and $Package::BatchId slots independently");
    }

    private static async Task RunBlueprintUpdatePreviewAndReapplyChecksAsync(
        Action<bool, string> check,
        string tempRoot,
        JsonSerializerOptions json)
    {
        var solRoot = Path.Combine(tempRoot, "pr8d-updates");
        Directory.CreateDirectory(solRoot);
        var sqlNs = XNamespace.Get("www.microsoft.com/sqlserver/dts/tasks/sqltask");
        var origConnGuid = "{88888888-1111-2222-3333-444444444444}";
        var origConnRef = "Package.ConnectionManagers[AuditDb]";

        // 1. Export v1.0.0 Control Flow blueprint and verify ContentHash + auto patch version bump on overwrite
        var srcPkg = new DtsxPackage { ObjectName = "SrcBp", RefId = "Package" };
        srcPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = origConnGuid,
            RefId = origConnRef,
            ObjectName = "AuditDb",
            CreationName = "OLEDB",
        });
        var stepA = new DtsxExecutable
        {
            DtsId = "{81000000-0000-0000-0000-000000000001}",
            RefId = "Package\\Log Start",
            ObjectName = "Log Start",
            CreationName = "Microsoft.ExecuteSQLTask",
            ExecutableType = "Microsoft.ExecuteSQLTask",
            RawObjectData = new XElement(
                SsisNamespaces.Dts + "ObjectData",
                new XElement(sqlNs + "SqlTaskData",
                    new XAttribute(sqlNs + "Connection", origConnGuid),
                    new XAttribute(sqlNs + "SqlStatementSource", "EXEC dbo.AuditStart @v = 1"))),
        };
        stepA.PropertyExpressions.Add(new SsisPropertyExpression("Description", "@[$Project::BatchName]"));
        srcPkg.Executables.Add(stepA);

        var expV1 = BlueprintExporter.ExportControlFlow(srcPkg, [stepA.DtsId], new BlueprintExportOptions("AuditStep", "v1 audit step", "1.0.0"));
        var savedV1 = BlueprintStore.SaveBlueprint(solRoot, expV1.Manifest, expV1.FragmentXml, expV1.Layout);
        check(savedV1.Version == "1.0.0"
            && !string.IsNullOrWhiteSpace(savedV1.ContentHash)
            && savedV1.ContentHash.Length == 64,
            "PR 8D SaveBlueprint persists deterministic 64-char SHA-256 ContentHash on v1.0.0");

        // Re-saving identical content does NOT bump version
        var expV1Dup = BlueprintExporter.ExportControlFlow(srcPkg, [stepA.DtsId], new BlueprintExportOptions("AuditStep", "v1 audit step", "1.0.0"));
        var savedV1Dup = BlueprintStore.SaveBlueprint(solRoot, expV1Dup.Manifest, expV1Dup.FragmentXml, expV1Dup.Layout);
        check(savedV1Dup.Version == "1.0.0" && savedV1Dup.ContentHash == savedV1.ContentHash,
            "PR 8D SaveBlueprint preserves version and ContentHash when content is unchanged");

        // 2. Instantiate v1.0.0 into TargetPkg WITH external upstream/downstream tasks + NamePrefix + slots
        var targetPkgPath = Path.Combine(solRoot, "TargetUpdatePkg.dtsx");
        var targetConnGuid = "{99999999-AAAA-BBBB-CCCC-DDDDDDDDDDDD}";
        var targetConnRef = "Package.ConnectionManagers[ProdAuditDb]";
        var targetPkg = new DtsxPackage { ObjectName = "TargetUpdatePkg", RefId = "Package" };
        targetPkg.ConnectionManagers.Add(new ConnectionManagerDocument
        {
            DtsId = targetConnGuid,
            RefId = targetConnRef,
            ObjectName = "ProdAuditDb",
            CreationName = "OLEDB",
        });
        var preTask = new DtsxExecutable
        {
            DtsId = "{82000000-0000-0000-0000-000000000001}",
            RefId = "Package\\Pre Task",
            ObjectName = "Pre Task",
            CreationName = "Microsoft.ExecuteSQLTask",
        };
        var postTask = new DtsxExecutable
        {
            DtsId = "{82000000-0000-0000-0000-000000000002}",
            RefId = "Package\\Post Task",
            ObjectName = "Post Task",
            CreationName = "Microsoft.ExecuteSQLTask",
        };
        targetPkg.Executables.Add(preTask);
        targetPkg.Executables.Add(postTask);

        var targetSidecar = new VariaLayoutSidecar { PackageName = "TargetUpdatePkg" };
        var loadedV1 = BlueprintStore.LoadBlueprint(solRoot, "AuditStep");
        var instRes = BlueprintInstantiator.InstantiateControlFlow(
            targetPkg,
            loadedV1,
            new BlueprintInstantiationOptions
            {
                DropX = 200,
                DropY = 120,
                NamePrefix = "Stage1_",
                ConnectionBindings = new Dictionary<string, BlueprintConnectionBinding>(StringComparer.OrdinalIgnoreCase)
                {
                    ["AuditDb"] = new BlueprintConnectionBinding(targetConnGuid, targetConnRef)
                },
                ParameterBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                {
                    ["BatchName"] = "$Project::ProdBatch"
                },
            },
            targetSidecar,
            solRoot);

        var addedBpTask = instRes.AddedExecutables[0];
        // Wire external incoming & outgoing precedence constraints around the blueprint instance!
        targetPkg.PrecedenceConstraints.Add(new DtsxPrecedenceConstraint
        {
            DtsId = "{82000000-0000-0000-0000-000000000010}",
            RefId = "Package.PrecedenceConstraints[PreToBp]",
            ObjectName = "PreToBp",
            From = preTask.RefId,
            To = addedBpTask.RefId,
            Value = 0,
            EvalOp = 2,
        });
        targetPkg.PrecedenceConstraints.Add(new DtsxPrecedenceConstraint
        {
            DtsId = "{82000000-0000-0000-0000-000000000011}",
            RefId = "Package.PrecedenceConstraints[BpToPost]",
            ObjectName = "BpToPost",
            From = addedBpTask.RefId,
            To = postTask.RefId,
            Value = 0,
            EvalOp = 2,
        });

        // Also track a second blueprint that will be deleted to test missingBlueprint status.
        var missingExp = BlueprintExporter.ExportControlFlow(srcPkg, [stepA.DtsId], new BlueprintExportOptions("GhostBp", "temp", "1.0.0"));
        BlueprintStore.SaveBlueprint(solRoot, missingExp.Manifest, missingExp.FragmentXml, missingExp.Layout);
        var loadedGhost = BlueprintStore.LoadBlueprint(solRoot, "GhostBp");
        BlueprintInstantiator.InstantiateControlFlow(
            targetPkg,
            loadedGhost,
            new BlueprintInstantiationOptions
            {
                NamePrefix = "Ghost_",
                ConnectionBindings = new Dictionary<string, BlueprintConnectionBinding>(StringComparer.OrdinalIgnoreCase)
                {
                    ["AuditDb"] = new BlueprintConnectionBinding(targetConnGuid, targetConnRef)
                },
                ParameterBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                {
                    ["BatchName"] = "$Project::ProdBatch"
                },
            },
            targetSidecar,
            solRoot);
        BlueprintStore.DeleteBlueprint(solRoot, "GhostBp");

        File.WriteAllText(targetPkgPath, DtsxSerializer.Write(targetPkg, DtsxSaveMode.MixedTeam), Utf8NoBom);
        VariaLayoutSerializer.SaveFile(solRoot, targetPkgPath, targetSidecar);

        using var dispatcher = new SsisStudioDispatcher();

        // CheckUpdates before blueprint changes: AuditStep is upToDate (no local edits), GhostBp is missingBlueprint
        var check1Args = JsonSerializer.SerializeToElement(new SsisStudioBlueprintsCheckUpdatesArgs(
            RootPath: solRoot,
            Packages: [new SsisStudioBlueprintUpdatePackageTargetDto("pkg-1", "TargetUpdatePkg.dtsx", targetPkgPath)]), json);
        var check1 = (SsisStudioBlueprintsCheckUpdatesResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.checkUpdates", check1Args, json, CancellationToken.None);
        var auditCheck1 = check1.Instances.FirstOrDefault(i => i.InstanceId == instRes.InstanceId);
        var ghostCheck1 = check1.Instances.FirstOrDefault(i => i.BlueprintName == "GhostBp");
        check(auditCheck1 is not null
            && auditCheck1.Status == BlueprintUpdateStatuses.UpToDate
            && !auditCheck1.HasLocalEdits
            && auditCheck1.InstalledVersion == "1.0.0"
            && auditCheck1.LatestVersion == "1.0.0",
            "PR 8D checkUpdates reports upToDate with hasLocalEdits=false right after instantiation");
        check(ghostCheck1 is not null && ghostCheck1.Status == BlueprintUpdateStatuses.MissingBlueprint,
            "PR 8D checkUpdates reports missingBlueprint when blueprint folder is deleted");

        // 3. Mutate the blueprint (update SQL + add a second task) and overwrite with default 1.0.0 -> auto-bumps to 1.0.1!
        stepA.RawObjectData = new XElement(
            SsisNamespaces.Dts + "ObjectData",
            new XElement(sqlNs + "SqlTaskData",
                new XAttribute(sqlNs + "Connection", origConnGuid),
                new XAttribute(sqlNs + "SqlStatementSource", "EXEC dbo.AuditStart @v = 2, @mode = 'strict'")));
        var stepB = new DtsxExecutable
        {
            DtsId = "{81000000-0000-0000-0000-000000000002}",
            RefId = "Package\\Log Metrics",
            ObjectName = "Log Metrics",
            CreationName = "Microsoft.ExecuteSQLTask",
            ExecutableType = "Microsoft.ExecuteSQLTask",
            RawObjectData = new XElement(
                SsisNamespaces.Dts + "ObjectData",
                new XElement(sqlNs + "SqlTaskData",
                    new XAttribute(sqlNs + "Connection", origConnGuid),
                    new XAttribute(sqlNs + "SqlStatementSource", "EXEC dbo.AuditMetrics"))),
        };
        srcPkg.Executables.Add(stepB);
        srcPkg.PrecedenceConstraints.Add(new DtsxPrecedenceConstraint
        {
            DtsId = "{81000000-0000-0000-0000-000000000010}",
            RefId = "Package.PrecedenceConstraints[StartToMetrics]",
            ObjectName = "StartToMetrics",
            From = stepA.RefId,
            To = stepB.RefId,
            Value = 0,
            EvalOp = 2,
        });

        var expV2 = BlueprintExporter.ExportControlFlow(srcPkg, [stepA.DtsId, stepB.DtsId], new BlueprintExportOptions("AuditStep", "v2 audit step", "1.0.0"));
        var savedV2 = BlueprintStore.SaveBlueprint(solRoot, expV2.Manifest, expV2.FragmentXml, expV2.Layout);
        check(savedV2.Version == "1.0.1" && savedV2.ContentHash != savedV1.ContentHash,
            "PR 8D SaveBlueprint auto-bumps patch version 1.0.0 -> 1.0.1 and updates ContentHash on changed content");

        // Verify manual higher version override is respected
        var expManual = BlueprintExporter.ExportControlFlow(srcPkg, [stepA.DtsId, stepB.DtsId], new BlueprintExportOptions("AuditStep", "v2.0 manual", "2.0.0"));
        var savedManual = BlueprintStore.SaveBlueprint(solRoot, expManual.Manifest, expManual.FragmentXml, expManual.Layout);
        check(savedManual.Version == "2.0.0",
            "PR 8D SaveBlueprint respects caller-specified higher version (2.0.0)");

        // Restore to 2.0.1 via auto-bump after adding a small description tweak so latest is 2.0.1
        var expV21 = BlueprintExporter.ExportControlFlow(srcPkg, [stepA.DtsId, stepB.DtsId], new BlueprintExportOptions("AuditStep", "v2.0.1 audit step", "1.0.0"));
        var savedV21 = BlueprintStore.SaveBlueprint(solRoot, expV21.Manifest, expV21.FragmentXml, expV21.Layout);
        check(savedV21.Version == "2.0.1",
            "PR 8D SaveBlueprint auto-bumps 2.0.0 -> 2.0.1 when caller leaves default 1.0.0");

        // 4. Locally customize the instantiated task in TargetUpdatePkg.dtsx to trigger hasLocalEdits=true!
        var localEditedPkg = DtsxSerializer.Parse(File.ReadAllText(targetPkgPath, Encoding.UTF8));
        var localBpTask = localEditedPkg.Executables.First(e => e.DtsId == addedBpTask.DtsId);
        localBpTask.Description = "Locally tweaked by developer";
        File.WriteAllText(targetPkgPath, DtsxSerializer.Write(localEditedPkg, DtsxSaveMode.MixedTeam), Utf8NoBom);

        var check2 = (SsisStudioBlueprintsCheckUpdatesResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.checkUpdates", check1Args, json, CancellationToken.None);
        var auditCheck2 = check2.Instances.First(i => i.InstanceId == instRes.InstanceId);
        check(auditCheck2.Status == BlueprintUpdateStatuses.UpdateAvailable
            && auditCheck2.InstalledVersion == "1.0.0"
            && auditCheck2.LatestVersion == "2.0.1"
            && auditCheck2.HasLocalEdits,
            "PR 8D checkUpdates detects updateAvailable (1.0.0 -> 2.0.1) AND hasLocalEdits=true after local package edit");

        // 5. PreviewReapply: strictly in-memory ZERO disk writes + exact Semantic Diff!
        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(solRoot, targetPkgPath);
        var pkgBytesBefore = File.ReadAllBytes(targetPkgPath);
        var sidecarBytesBefore = File.ReadAllBytes(sidecarPath);
        var filesBefore = Directory.GetFiles(solRoot, "*", SearchOption.AllDirectories).OrderBy(static f => f, StringComparer.Ordinal).ToList();

        var previewArgs = JsonSerializer.SerializeToElement(new SsisStudioBlueprintsPreviewReapplyArgs(
            RootPath: solRoot,
            PackagePath: targetPkgPath,
            InstanceId: instRes.InstanceId), json);
        var previewRes = (SsisStudioBlueprintsPreviewReapplyResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.previewReapply", previewArgs, json, CancellationToken.None);

        var pkgBytesAfter = File.ReadAllBytes(targetPkgPath);
        var sidecarBytesAfter = File.ReadAllBytes(sidecarPath);
        var filesAfter = Directory.GetFiles(solRoot, "*", SearchOption.AllDirectories).OrderBy(static f => f, StringComparer.Ordinal).ToList();

        check(pkgBytesBefore.SequenceEqual(pkgBytesAfter)
            && sidecarBytesBefore.SequenceEqual(sidecarBytesAfter)
            && filesBefore.SequenceEqual(filesAfter),
            "PR 8D previewReapply performs ZERO disk writes (package, sidecar, and directory tree byte-identical)");
        check(previewRes.CanApply
            && previewRes.HasLocalEdits
            && previewRes.Warnings.Any(w => w.Contains("Local edits", StringComparison.OrdinalIgnoreCase))
            && previewRes.InstalledVersion == "1.0.0"
            && previewRes.LatestVersion == "2.0.1",
            "PR 8D previewReapply reports canApply=true, hasLocalEdits=true, and local-edits warning");
        check(previewRes.SemanticDiff.ModifiedCount >= 1
            && previewRes.SemanticDiff.AddedCount >= 1
            && previewRes.SemanticDiff.Items.Any(i => i.ChangeKind == "modified" && i.Name == "Stage1_Log Start")
            && previewRes.SemanticDiff.Items.Any(i => i.ChangeKind == "added" && i.Name == "Stage1_Log Metrics"),
            "PR 8D previewReapply produces exact Semantic Diff (Modified Stage1_Log Start + Added Stage1_Log Metrics)");
        check(previewRes.PreservedSlotBindings.TryGetValue("connection:AuditDb", out var preservedConn)
            && preservedConn == targetConnRef
            && previewRes.PreservedSlotBindings.TryGetValue("parameter:BatchName", out var preservedParam)
            && preservedParam == "$Project::ProdBatch",
            "PR 8D previewReapply preserves existing connection and parameter slot bindings");

        // 6. Test Reapply atomic disk write + preserved external constraints + idempotency!
        var reapplyArgs = JsonSerializer.SerializeToElement(new SsisStudioBlueprintsReapplyArgs(
            RootPath: solRoot,
            PackagePath: targetPkgPath,
            InstanceId: instRes.InstanceId), json);
        var reapplyRes = (SsisStudioBlueprintsReapplyResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.reapply", reapplyArgs, json, CancellationToken.None);

        check(reapplyRes.Applied && reapplyRes.PreviousVersion == "1.0.0" && reapplyRes.AppliedVersion == "2.0.1",
            "PR 8D reapply applies confirmed update atomically (1.0.0 -> 2.0.1)");

        var reloadedPkg = DtsxSerializer.Parse(File.ReadAllText(targetPkgPath, Encoding.UTF8));
        var updatedLogStart = reloadedPkg.Executables.FirstOrDefault(e => e.ObjectName == "Stage1_Log Start");
        var updatedLogMetrics = reloadedPkg.Executables.FirstOrDefault(e => e.ObjectName == "Stage1_Log Metrics");
        check(updatedLogStart is not null
            && updatedLogStart.RawObjectData?.ToString().Contains("@mode = 'strict'", StringComparison.Ordinal) == true
            && updatedLogStart.RawObjectData?.ToString().Contains(targetConnGuid, StringComparison.OrdinalIgnoreCase) == true
            && updatedLogMetrics is not null,
            "PR 8D reapply writes updated SQL, new task, NamePrefix, and preserved connection binding to .dtsx");
        check(reloadedPkg.PrecedenceConstraints.Any(pc => pc.From == preTask.RefId && pc.To == updatedLogStart!.RefId)
            && reloadedPkg.PrecedenceConstraints.Any(pc => pc.From == updatedLogStart!.RefId && pc.To == postTask.RefId),
            "PR 8D reapply preserves BOTH incoming and outgoing external precedence constraints");

        // Idempotency: checkUpdates immediately after reapply reports upToDate + hasLocalEdits=false!
        var check3 = (SsisStudioBlueprintsCheckUpdatesResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.checkUpdates", check1Args, json, CancellationToken.None);
        var auditCheck3 = check3.Instances.First(i => i.InstanceId == instRes.InstanceId);
        check(auditCheck3.Status == BlueprintUpdateStatuses.UpToDate
            && !auditCheck3.HasLocalEdits
            && auditCheck3.InstalledVersion == "2.0.1"
            && auditCheck3.MemberIds.Count == 2,
            "PR 8D checkUpdates after reapply is idempotent (upToDate, hasLocalEdits=false, updated MemberIds)");

        // 7. New required slot detection during previewReapply + override resolution!
        stepB.PropertyExpressions.Add(new SsisPropertyExpression("Description", "@[$Project::NewRequiredTag]"));
        var expNewSlot = BlueprintExporter.ExportControlFlow(srcPkg, [stepA.DtsId, stepB.DtsId], new BlueprintExportOptions("AuditStep", "adds required param", "1.0.0"));
        var savedNewSlot = BlueprintStore.SaveBlueprint(solRoot, expNewSlot.Manifest, expNewSlot.FragmentXml, expNewSlot.Layout);
        check(savedNewSlot.Version == "2.0.2", "PR 8D SaveBlueprint bumps 2.0.1 -> 2.0.2 when new required parameter slot is added");

        var previewMissingSlot = (SsisStudioBlueprintsPreviewReapplyResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.previewReapply", previewArgs, json, CancellationToken.None);
        check(!previewMissingSlot.CanApply
            && previewMissingSlot.MissingRequiredSlots.Parameters.Any(p => p.Name == "NewRequiredTag"),
            "PR 8D previewReapply detects new required slot and blocks apply until bound (canApply=false)");

        var previewWithOverrideArgs = JsonSerializer.SerializeToElement(new SsisStudioBlueprintsPreviewReapplyArgs(
            RootPath: solRoot,
            PackagePath: targetPkgPath,
            InstanceId: instRes.InstanceId,
            ParameterBindingOverrides: new Dictionary<string, string> { ["NewRequiredTag"] = "$Project::ProdTag" }), json);
        var previewWithOverride = (SsisStudioBlueprintsPreviewReapplyResult)await dispatcher.DispatchAsync("ssisStudio.blueprints.previewReapply", previewWithOverrideArgs, json, CancellationToken.None);
        check(previewWithOverride.CanApply
            && previewWithOverride.MissingRequiredSlots.Parameters.Count == 0
            && previewWithOverride.PreservedSlotBindings.TryGetValue("parameter:NewRequiredTag", out var boundTag)
            && boundTag == "$Project::ProdTag",
            "PR 8D previewReapply succeeds with canApply=true once new required slot override is provided");

        // 8. Data Flow blueprint update preserves upstream & downstream external Data Flow paths!
        var dfSolRoot = Path.Combine(tempRoot, "pr8d-df-updates");
        Directory.CreateDirectory(dfSolRoot);
        var dfSrcPkg = new DtsxPackage { ObjectName = "DfSrc", RefId = "Package" };
        var dfComp = new DtsxPipelineComponent
        {
            Id = "Package\\DFT\\Cleanse",
            RefId = "Package\\DFT\\Cleanse",
            Name = "Cleanse",
            ComponentClassId = "Microsoft.DerivedColumn",
        };
        var dfIn = new DtsxComponentInput { Id = "Package\\DFT\\Cleanse.Inputs[In]", RefId = "Package\\DFT\\Cleanse.Inputs[In]", Name = "In" };
        dfIn.InputColumns.Add(new DtsxPipelineColumn { Id = "Package\\DFT\\Cleanse.Inputs[In].Columns[Email]", RefId = "Package\\DFT\\Cleanse.Inputs[In].Columns[Email]", Name = "Email", CachedName = "Email", LineageId = "Package\\DFT\\Src.Outputs[Out].Columns[Email]", DataType = "wstr", Length = 200 });
        dfComp.Inputs.Add(dfIn);
        var dfOut = new DtsxComponentOutput { Id = "Package\\DFT\\Cleanse.Outputs[Out]", RefId = "Package\\DFT\\Cleanse.Outputs[Out]", Name = "Out", SynchronousInputId = "Package\\DFT\\Cleanse.Inputs[In]" };
        var dfOutCol = new DtsxPipelineColumn { Id = "Package\\DFT\\Cleanse.Outputs[Out].Columns[CleanEmail]", RefId = "Package\\DFT\\Cleanse.Outputs[Out].Columns[CleanEmail]", Name = "CleanEmail", LineageId = "Package\\DFT\\Cleanse.Outputs[Out].Columns[CleanEmail]", DataType = "wstr", Length = 200 };
        dfOutCol.UnknownElements.Add(new XElement("properties", new XElement("property", new XAttribute("name", "Expression"), "LOWER(#{Package\\DFT\\Src.Outputs[Out].Columns[Email]})")));
        dfOut.OutputColumns.Add(dfOutCol);
        dfComp.Outputs.Add(dfOut);

        var dfSrcTask = new DtsxExecutable
        {
            DtsId = "{83000000-0000-0000-0000-000000000001}",
            RefId = "Package\\DFT",
            ObjectName = "DFT",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline { Version = "1", Components = [dfComp] },
        };
        dfSrcPkg.Executables.Add(dfSrcTask);
        var dfExpV1 = BlueprintExporter.ExportDataFlow(dfSrcPkg, dfSrcTask, [dfComp.RefId], new BlueprintExportOptions("EmailCleanse", "v1", "1.0.0"));
        BlueprintStore.SaveBlueprint(dfSolRoot, dfExpV1.Manifest, dfExpV1.FragmentXml, dfExpV1.Layout);

        // Target package with Upstream -> Cleanse (from blueprint) -> Downstream
        var dfTargetPkg = new DtsxPackage { ObjectName = "DfTarget", RefId = "Package" };
        var upComp = new DtsxPipelineComponent { Id = "Package\\TargetDFT\\Upstream", RefId = "Package\\TargetDFT\\Upstream", Name = "Upstream", ComponentClassId = "Microsoft.OLEDBSource" };
        var upOut = new DtsxComponentOutput { Id = "Package\\TargetDFT\\Upstream.Outputs[Out]", RefId = "Package\\TargetDFT\\Upstream.Outputs[Out]", Name = "Out" };
        var upLid = "Package\\TargetDFT\\Upstream.Outputs[Out].Columns[WorkEmail]";
        upOut.OutputColumns.Add(new DtsxPipelineColumn { Id = upLid, RefId = upLid, Name = "WorkEmail", LineageId = upLid, DataType = "wstr", Length = 200 });
        upComp.Outputs.Add(upOut);

        var downComp = new DtsxPipelineComponent { Id = "Package\\TargetDFT\\Downstream", RefId = "Package\\TargetDFT\\Downstream", Name = "Downstream", ComponentClassId = "Microsoft.OLEDBDestination" };
        var downIn = new DtsxComponentInput { Id = "Package\\TargetDFT\\Downstream.Inputs[In]", RefId = "Package\\TargetDFT\\Downstream.Inputs[In]", Name = "In" };
        downComp.Inputs.Add(downIn);

        var dfTargetTask = new DtsxExecutable
        {
            DtsId = "{84000000-0000-0000-0000-000000000001}",
            RefId = "Package\\TargetDFT",
            ObjectName = "TargetDFT",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline { Version = "1", Components = [upComp, downComp] },
        };
        dfTargetPkg.Executables.Add(dfTargetTask);
        var dfSidecar = new VariaLayoutSidecar { PackageName = "DfTarget" };
        var dfInst = BlueprintInstantiator.InstantiateDataFlow(
            dfTargetPkg,
            dfTargetTask,
            BlueprintStore.LoadBlueprint(dfSolRoot, "EmailCleanse"),
            new BlueprintInstantiationOptions
            {
                InputColumnBindings = new Dictionary<string, BlueprintInputColumnBinding>(StringComparer.OrdinalIgnoreCase)
                {
                    ["Email"] = new BlueprintInputColumnBinding(upComp.RefId, upOut.RefId, upLid, "WorkEmail", "wstr", 200)
                }
            },
            dfSidecar,
            dfSolRoot);

        // Attach external outgoing path Cleanse -> Downstream
        var instCleanse = dfInst.AddedComponents[0];
        var instCleanLid = instCleanse.Outputs[0].OutputColumns[0].LineageId!;
        downIn.InputColumns.Add(new DtsxPipelineColumn { Id = "Package\\TargetDFT\\Downstream.Inputs[In].Columns[CleanEmail]", RefId = "Package\\TargetDFT\\Downstream.Inputs[In].Columns[CleanEmail]", Name = "CleanEmail", CachedName = "CleanEmail", LineageId = instCleanLid, DataType = "wstr", Length = 200 });
        dfTargetTask.DataFlow!.Paths.Add(new DtsxPipelinePath
        {
            Id = "Package\\TargetDFT.Paths[CleanseToDown]",
            RefId = "Package\\TargetDFT.Paths[CleanseToDown]",
            Name = "CleanseToDown",
            StartId = instCleanse.Outputs[0].RefId,
            EndId = downIn.RefId,
        });

        // Update Data Flow blueprint to TRIM(LOWER(...)) -> auto-bumps to 1.0.1
        dfOutCol.UnknownElements.Clear();
        dfOutCol.UnknownElements.Add(new XElement("properties", new XElement("property", new XAttribute("name", "Expression"), "TRIM(LOWER(#{Package\\DFT\\Src.Outputs[Out].Columns[Email]}))")));
        var dfExpV2 = BlueprintExporter.ExportDataFlow(dfSrcPkg, dfSrcTask, [dfComp.RefId], new BlueprintExportOptions("EmailCleanse", "v2 trimmed", "1.0.0"));
        BlueprintStore.SaveBlueprint(dfSolRoot, dfExpV2.Manifest, dfExpV2.FragmentXml, dfExpV2.Layout);

        var dfApplied = BlueprintUpdater.ReapplyInMemory(dfSolRoot, dfTargetPkg, dfSidecar, dfInst.InstanceId);
        var updatedDfTask = dfApplied.UpdatedPackage.Executables[0];
        var updatedCleanse = updatedDfTask.DataFlow!.Components.First(c => c.Name == "Cleanse");
        check(dfApplied.Summary.CanApply
            && updatedDfTask.DataFlow.Paths.Any(p => p.StartId == upOut.RefId && p.EndId == updatedCleanse.Inputs[0].RefId)
            && updatedDfTask.DataFlow.Paths.Any(p => p.StartId == updatedCleanse.Outputs[0].RefId && p.EndId == downIn.RefId),
            "PR 8D Data Flow reapply preserves BOTH upstream incoming and downstream outgoing Data Flow paths");
        check(updatedCleanse.Outputs[0].OutputColumns[0].UnknownElements[0].Element("property")?.Value.Contains("TRIM(LOWER(", StringComparison.Ordinal) == true,
            "PR 8D Data Flow reapply updates Derived Column expression while keeping bound upstream lineageId");
    }

    private static void RunScriptFidelityChecks(Action<bool, string> check, string tempRoot)
    {
        var solRoot = Path.Combine(tempRoot, "script-fidelity");
        Directory.CreateDirectory(solRoot);

        // =====================================================================
        // 1. Embedded varia.script.json full metadata preservation & fresh VSTA isolation
        //    + 2a. Control Flow ScriptTask DtsVariables.g.cs wrapper generation
        // =====================================================================
        var origVsta = "ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        var srcLocalDir = Path.Combine(solRoot, "scripts", "SrcPkg", "TierB_Processor");
        Directory.CreateDirectory(srcLocalDir);
        File.WriteAllText(
            Path.Combine(srcLocalDir, "ScriptMain.cs"),
            "public sealed class ScriptMain { public void Main() {} }\n",
            Utf8NoBom);
        File.WriteAllText(
            Path.Combine(srcLocalDir, SsisScriptManifest.FileName),
            SsisScriptManifestSerializer.Write(new SsisScriptManifest
            {
                Kind = "scriptTask",
                IsShared = false,
                VstaProjectName = origVsta,
                Language = "CSharp",
                TargetServerVersion = "SQLServer2019",
                Tier = "tierB",
                TargetFramework = "net11.0",
                ProxyDeliveryMode = "proxyPath",
                ProxyPathParameter = "$Project::SrcProxyRoot",
                RuntimeDeployment = "selfContained",
                BatchSize = 2500,
                EntryPoint = "RunProcessor",
                UseILRepackIfCached = true,
                ReadOnlyVariables = ["User::SrcLimit"],
                ReadWriteVariables = ["User::SrcStatus"],
                Packages = [new ScriptNuGetPackageRef("Newtonsoft.Json", "13.0.3")],
                SharedLibraries = [new ScriptSharedLibraryRef("libs/Common/Common.csproj", "net11.0")],
                Contract = new SsisScriptContract
                {
                    Inputs = [new ScriptContractSlot("Limit", "int", Required: true, Description: "Row cap")],
                    Outputs = [new ScriptContractSlot("Status", "string", Required: false)],
                },
            }),
            Utf8NoBom);

        var srcPkg = new DtsxPackage { ObjectName = "SrcPkg", RefId = "Package" };
        var srcProj = new ScriptTaskProject
        {
            ProjectName = origVsta,
            Language = "CSharp",
            EntryPoint = "RunProcessor",
        };
        srcProj.ReadOnlyVariables.Add("User::SrcLimit");
        srcProj.ReadWriteVariables.Add("User::SrcStatus");
        var srcTask = new DtsxExecutable
        {
            DtsId = "{95000000-0000-0000-0000-000000000001}",
            RefId = "Package\\TierB Processor",
            ObjectName = "TierB Processor",
            CreationName = "Microsoft.ScriptTask",
            ExecutableType = "Microsoft.ScriptTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData", ScriptTaskProjectCodec.ToElement(srcProj, includeBinaries: false)),
        };
        srcPkg.Executables.Add(srcTask);

        var srcSidecar = new VariaLayoutSidecar { PackageName = "SrcPkg" };
        srcSidecar.Scripts[srcTask.DtsId] = new VariaScriptBinding(
            Kind: "scriptTask",
            TargetId: srcTask.DtsId,
            ProjectName: origVsta,
            SourcePath: "scripts/SrcPkg/TierB_Processor",
            Tier: "tierB",
            IsLinked: false);

        var expEmbedded = BlueprintExporter.ExportControlFlow(
            srcPkg,
            [srcTask.DtsId],
            new BlueprintExportOptions("TierBScriptTaskBp", "Tier B embedded script fidelity", "1.0.0"),
            srcSidecar,
            solRoot);

        var embeddedManifestKey = "scripts/script_1/varia.script.json";
        check(expEmbedded.Manifest.Slots.Parameters.Any(p => p.Name == "SrcProxyRoot" && !p.Required),
            "BlueprintExporter discovers Tier B ProxyPathParameter as an optional parameter slot even when not in ReadOnlyVariables");
        check(expEmbedded.EmbeddedScriptFiles.TryGetValue(embeddedManifestKey, out var embeddedManifestJson)
            && !embeddedManifestJson.Contains("\"vstaProjectName\"", StringComparison.OrdinalIgnoreCase)
            && !embeddedManifestJson.Contains("\"targetServerVersion\"", StringComparison.OrdinalIgnoreCase)
            && !embeddedManifestJson.Contains(origVsta, StringComparison.OrdinalIgnoreCase)
            && !embeddedManifestJson.Contains("SQLServer2019", StringComparison.OrdinalIgnoreCase),
            "BlueprintExporter emits portable varia.script.json clearing vstaProjectName and targetServerVersion");

        var parsedPortable = SsisScriptManifestSerializer.Parse(embeddedManifestJson!);
        check(parsedPortable.VstaProjectName is null
            && parsedPortable.Tier == "tierB"
            && parsedPortable.TargetFramework == "net11.0"
            && parsedPortable.ProxyDeliveryMode == "proxyPath"
            && parsedPortable.ProxyPathParameter == "$Project::SrcProxyRoot"
            && parsedPortable.RuntimeDeployment == "selfContained"
            && parsedPortable.BatchSize == 2500
            && parsedPortable.UseILRepackIfCached
            && parsedPortable.Packages.Count == 1 && parsedPortable.Packages[0].Id == "Newtonsoft.Json" && parsedPortable.Packages[0].Version == "13.0.3"
            && parsedPortable.SharedLibraries.Count == 1 && parsedPortable.SharedLibraries[0].Path == "libs/Common/Common.csproj" && parsedPortable.SharedLibraries[0].TargetFramework == "net11.0"
            && parsedPortable.Contract?.Inputs.Count == 1 && parsedPortable.Contract.Inputs[0].Name == "Limit"
            && parsedPortable.Contract?.Outputs.Count == 1 && parsedPortable.Contract.Outputs[0].Name == "Status",
            "Portable embedded varia.script.json preserves packages, sharedLibraries, Tier B settings, useILRepackIfCached, and contract");

        BlueprintStore.SaveBlueprint(solRoot, expEmbedded.Manifest, expEmbedded.FragmentXml, expEmbedded.Layout, expEmbedded.EmbeddedScriptFiles);
        var loadedEmbedded = BlueprintStore.LoadBlueprint(solRoot, "TierBScriptTaskBp");

        var targetPkg = new DtsxPackage { ObjectName = "TargetFidelityPkg", RefId = "Package" };
        targetPkg.Variables.Add(new DtsxVariable { Namespace = "User", ObjectName = "DestLimit", DataType = 3, Value = "100" });
        targetPkg.Variables.Add(new DtsxVariable { Namespace = "User", ObjectName = "DestStatus", DataType = 8, Value = "Ready" });
        var targetSidecar = new VariaLayoutSidecar { PackageName = "TargetFidelityPkg" };

        var instOpts = new BlueprintInstantiationOptions
        {
            TargetServerVersion = SsisTargetServerVersion.SqlServer2025,
            ParameterBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                ["SrcProxyRoot"] = "$Project::ProdProxyRoot",
            },
            VariableBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                ["SrcLimit"] = "User::DestLimit",
                ["SrcStatus"] = "User::DestStatus",
            },
        };

        var inst1 = BlueprintInstantiator.InstantiateControlFlow(targetPkg, loadedEmbedded, instOpts, targetSidecar, solRoot);
        var inst2 = BlueprintInstantiator.InstantiateControlFlow(targetPkg, loadedEmbedded, instOpts, targetSidecar, solRoot);

        var b1 = inst1.AddedScriptBindings.Values.Single();
        var b2 = inst2.AddedScriptBindings.Values.Single();
        var localDir1 = Path.Combine(solRoot, b1.SourcePath.Replace('/', Path.DirectorySeparatorChar));
        var localDir2 = Path.Combine(solRoot, b2.SourcePath.Replace('/', Path.DirectorySeparatorChar));
        var localManifest1 = SsisScriptManifestSerializer.Parse(File.ReadAllText(Path.Combine(localDir1, SsisScriptManifest.FileName), Encoding.UTF8));
        var localManifest2 = SsisScriptManifestSerializer.Parse(File.ReadAllText(Path.Combine(localDir2, SsisScriptManifest.FileName), Encoding.UTF8));

        check(!localManifest1.IsShared
            && !localManifest2.IsShared
            && localManifest1.VstaProjectName == b1.ProjectName
            && localManifest2.VstaProjectName == b2.ProjectName
            && localManifest1.VstaProjectName != localManifest2.VstaProjectName
            && localManifest1.VstaProjectName != origVsta
            && localManifest1.TargetServerVersion == "SQLServer2025",
            "Instantiated local varia.script.json preserves fresh isolated VstaProjectName, IsShared=false, and target ServerVersion");

        check(localManifest1.Tier == "tierB"
            && b1.Tier == "tierB"
            && localManifest1.TargetFramework == "net11.0"
            && localManifest1.ProxyDeliveryMode == "proxyPath"
            && localManifest1.ProxyPathParameter == "$Project::ProdProxyRoot"
            && localManifest1.RuntimeDeployment == "selfContained"
            && localManifest1.BatchSize == 2500
            && localManifest1.UseILRepackIfCached
            && localManifest1.Packages.Count == 1 && localManifest1.Packages[0].Id == "Newtonsoft.Json"
            && localManifest1.SharedLibraries.Count == 1 && localManifest1.SharedLibraries[0].Path == "libs/Common/Common.csproj"
            && localManifest1.Contract?.Inputs.Count == 1 && localManifest1.Contract.Outputs.Count == 1
            && localManifest1.ReadOnlyVariables.Contains("User::DestLimit", StringComparer.Ordinal)
            && localManifest1.ReadWriteVariables.Contains("User::DestStatus", StringComparer.Ordinal),
            "Instantiated local varia.script.json merges packages, sharedLibraries, Tier B fields, contract, and rebound variables");

        // Verify Tier B blueprint scripts do NOT get Tier A DtsVariables.g.cs wrappers (which reference Microsoft.SqlServer.Dts.Runtime).
        var tierBDtsVarsPath = Path.Combine(localDir1, "DtsVariables.g.cs");
        check(!File.Exists(tierBDtsVarsPath),
            "Blueprint instantiation does NOT generate Tier A DtsVariables.g.cs for Tier B ScriptTask");

        // Dedicated Tier A ScriptTask check: verify DtsVariables.g.cs IS generated with fresh namespace & typed variables!
        var tierAOrigVsta = "ST_12341234123412341234123412341234";
        var tierASrcDir = Path.Combine(solRoot, "scripts", "SrcPkg", "TierA_Task");
        Directory.CreateDirectory(tierASrcDir);
        File.WriteAllText(Path.Combine(tierASrcDir, "ScriptMain.cs"), "public partial class ScriptMain { public void Main() {} }\n", Utf8NoBom);
        File.WriteAllText(
            Path.Combine(tierASrcDir, SsisScriptManifest.FileName),
            SsisScriptManifestSerializer.Write(new SsisScriptManifest
            {
                Kind = "scriptTask",
                IsShared = false,
                VstaProjectName = tierAOrigVsta,
                Language = "CSharp",
                TargetServerVersion = "SQLServer2019",
                Tier = "tierA",
                EntryPoint = "Main",
                ReadOnlyVariables = ["User::SrcLimit"],
                ReadWriteVariables = ["User::SrcStatus"],
                Packages = [new ScriptNuGetPackageRef("Newtonsoft.Json", "13.0.3")],
            }),
            Utf8NoBom);
        var tierAProj = new ScriptTaskProject { ProjectName = tierAOrigVsta, Language = "CSharp", EntryPoint = "Main" };
        tierAProj.ReadOnlyVariables.Add("User::SrcLimit");
        tierAProj.ReadWriteVariables.Add("User::SrcStatus");
        var tierATask = new DtsxExecutable
        {
            DtsId = "{95000000-0000-0000-0000-000000000002}",
            RefId = "Package\\TierA Task",
            ObjectName = "TierA Task",
            CreationName = "Microsoft.ScriptTask",
            ExecutableType = "Microsoft.ScriptTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData", ScriptTaskProjectCodec.ToElement(tierAProj, includeBinaries: false)),
        };
        srcPkg.Executables.Add(tierATask);
        srcSidecar.Scripts[tierATask.DtsId] = new VariaScriptBinding("scriptTask", tierATask.DtsId, tierAOrigVsta, "scripts/SrcPkg/TierA_Task", Tier: "tierA", IsLinked: false);

        var expTierA = BlueprintExporter.ExportControlFlow(srcPkg, [tierATask.DtsId], new BlueprintExportOptions("TierAScriptTaskBp"), srcSidecar, solRoot);
        BlueprintStore.SaveBlueprint(solRoot, expTierA.Manifest, expTierA.FragmentXml, expTierA.Layout, expTierA.EmbeddedScriptFiles);
        var loadedTierA = BlueprintStore.LoadBlueprint(solRoot, "TierAScriptTaskBp");
        var instTierA = BlueprintInstantiator.InstantiateControlFlow(targetPkg, loadedTierA, instOpts, targetSidecar, solRoot);
        var tierABinding = instTierA.AddedScriptBindings.Values.Single();
        var tierALocalDir = Path.Combine(solRoot, tierABinding.SourcePath.Replace('/', Path.DirectorySeparatorChar));
        var dtsVarsPath = Path.Combine(tierALocalDir, "DtsVariables.g.cs");
        check(File.Exists(dtsVarsPath), "Blueprint instantiation generates DtsVariables.g.cs for local Tier A ScriptTask");
        var dtsVarsCode = File.ReadAllText(dtsVarsPath, Encoding.UTF8);
        check(dtsVarsCode.Contains($"namespace {tierABinding.ProjectName}", StringComparison.Ordinal)
            && dtsVarsCode.Contains("public int DestLimit", StringComparison.Ordinal)
            && dtsVarsCode.Contains("public string DestStatus", StringComparison.Ordinal)
            && dtsVarsCode.Contains("set { _variables[\"User::DestStatus\"].Value = value; }", StringComparison.Ordinal),
            "Generated Tier A ScriptTask DtsVariables.g.cs uses fresh VSTA namespace and typed target package variables");

        // Tampered embedded varia.script.json with hardcoded VstaProjectName MUST NOT clobber freshly allocated VstaProjectName!
        var tamperedFiles = new Dictionary<string, string>(loadedEmbedded.EmbeddedScriptFiles, StringComparer.Ordinal)
        {
            [embeddedManifestKey] = SsisScriptManifestSerializer.Write(new SsisScriptManifest
            {
                Kind = "scriptTask",
                IsShared = false,
                VstaProjectName = "ST_TAMPERED_MUST_NOT_WIN",
                TargetServerVersion = "SQLServer2019",
                Tier = "tierA",
                Packages = [new ScriptNuGetPackageRef("Dapper", "2.1.35")],
            }),
        };
        var tamperedBp = loadedEmbedded with { EmbeddedScriptFiles = tamperedFiles };
        var instTampered = BlueprintInstantiator.InstantiateControlFlow(targetPkg, tamperedBp, instOpts, targetSidecar, solRoot);
        var bTampered = instTampered.AddedScriptBindings.Values.Single();
        var tamperedLocalManifest = SsisScriptManifestSerializer.Parse(
            File.ReadAllText(Path.Combine(solRoot, bTampered.SourcePath.Replace('/', Path.DirectorySeparatorChar), SsisScriptManifest.FileName), Encoding.UTF8));
        check(tamperedLocalManifest.VstaProjectName == bTampered.ProjectName
            && tamperedLocalManifest.VstaProjectName != "ST_TAMPERED_MUST_NOT_WIN"
            && tamperedLocalManifest.TargetServerVersion == "SQLServer2025"
            && tamperedLocalManifest.Packages.Any(p => p.Id == "Dapper"),
            "BlueprintInstantiator intercepts varia.script.json and never overwrites freshly allocated VstaProjectName");

        // PreviewReapply on script-bearing blueprint performs ZERO disk writes (no *.g.cs or varia.script.json created)
        var filesBeforePreview = Directory.GetFiles(solRoot, "*", SearchOption.AllDirectories).OrderBy(static f => f, StringComparer.Ordinal).ToList();
        var scriptPreview = BlueprintUpdater.PreviewReapply(solRoot, targetPkg, targetSidecar, inst1.InstanceId);
        var filesAfterPreview = Directory.GetFiles(solRoot, "*", SearchOption.AllDirectories).OrderBy(static f => f, StringComparer.Ordinal).ToList();
        check(scriptPreview.CanApply && filesBeforePreview.SequenceEqual(filesAfterPreview),
            "BlueprintUpdater.PreviewReapply on script-bearing blueprint performs zero disk writes");

        // =====================================================================
        // 2b. Data Flow ScriptComponent *.g.cs generation (DtsVariables + BufferWrapper + ComponentWrapper)
        //     + embedded metadata preservation
        // =====================================================================
        var scOrigVsta = "SC_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        var scLocalDir = Path.Combine(solRoot, "scripts", "DfScriptSrc", "Cleanse_Script");
        Directory.CreateDirectory(scLocalDir);
        File.WriteAllText(Path.Combine(scLocalDir, "main.cs"), "public class ScriptMain : UserComponent {}\n", Utf8NoBom);
        File.WriteAllText(Path.Combine(scLocalDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(new SsisScriptManifest
        {
            Kind = "scriptComponent",
            IsShared = false,
            VstaProjectName = scOrigVsta,
            Language = "CSharp",
            TargetServerVersion = "SQLServer2019",
            Tier = "tierA",
            Packages = [new ScriptNuGetPackageRef("Humanizer.Core", "2.14.1")],
        }), Utf8NoBom);

        var scComp = new DtsxPipelineComponent
        {
            Id = "4",
            RefId = "Package\\DFT\\Cleanse Script",
            Name = "Cleanse Script",
            ComponentClassId = "Microsoft.ManagedComponentHost",
        };
        var scProj = new ScriptComponentProject { VstaProjectName = scOrigVsta, Language = "CSharp" };
        scProj.ReadOnlyVariables.Add("User::RegionCode");
        scProj.SourceItems.Add(new SsisScriptSourceItem("main.cs", "public class ScriptMain : UserComponent {}\n"));
        ScriptComponentCodec.Write(scComp, scProj, includeBinaries: false);
        var scIn = new DtsxComponentInput { Id = "5", RefId = "Package\\DFT\\Cleanse Script.Inputs[Input 0]", Name = "Input 0" };
        scIn.InputColumns.Add(new DtsxPipelineColumn
        {
            Id = "6",
            RefId = "Package\\DFT\\Cleanse Script.Inputs[Input 0].Columns[CustomerEmail]",
            Name = "CustomerEmail",
            CachedName = "CustomerEmail",
            LineageId = "10",
            DataType = "wstr",
            Length = 200,
        });
        scComp.Inputs.Add(scIn);
        var scOut = new DtsxComponentOutput
        {
            Id = "7",
            RefId = "Package\\DFT\\Cleanse Script.Outputs[Output 0]",
            Name = "Output 0",
            SynchronousInputId = "5",
        };
        scOut.OutputColumns.Add(new DtsxPipelineColumn
        {
            Id = "8",
            RefId = "Package\\DFT\\Cleanse Script.Outputs[Output 0].Columns[NormalizedEmail]",
            Name = "NormalizedEmail",
            LineageId = "20",
            DataType = "wstr",
            Length = 200,
        });
        scComp.Outputs.Add(scOut);

        var dfSrcPkg = new DtsxPackage { ObjectName = "DfScriptSrc", RefId = "Package" };
        var dfSrcTask = new DtsxExecutable
        {
            DtsId = "{95000000-0000-0000-0000-000000000010}",
            RefId = "Package\\DFT",
            ObjectName = "DFT",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline { Version = "1", Components = [scComp] },
        };
        dfSrcPkg.Executables.Add(dfSrcTask);
        var dfSrcSidecar = new VariaLayoutSidecar { PackageName = "DfScriptSrc" };
        dfSrcSidecar.Scripts[scComp.RefId] = new VariaScriptBinding("scriptComponent", scComp.RefId, scOrigVsta, "scripts/DfScriptSrc/Cleanse_Script", Tier: "tierA", IsLinked: false);

        var dfExp = BlueprintExporter.ExportDataFlow(dfSrcPkg, dfSrcTask, [scComp.RefId], new BlueprintExportOptions("LocalScriptCompBp"), dfSrcSidecar, solRoot);
        BlueprintStore.SaveBlueprint(solRoot, dfExp.Manifest, dfExp.FragmentXml, dfExp.Layout, dfExp.EmbeddedScriptFiles);
        var loadedDfBp = BlueprintStore.LoadBlueprint(solRoot, "LocalScriptCompBp");

        var dfTargetPkg = new DtsxPackage { ObjectName = "DfScriptTarget", RefId = "Package" };
        dfTargetPkg.Variables.Add(new DtsxVariable { Namespace = "User", ObjectName = "ProdRegion", DataType = 8, Value = "US" });
        var dfUpComp = new DtsxPipelineComponent { Id = "400", RefId = "Package\\TargetDFT\\Src", Name = "Src", ComponentClassId = "Microsoft.OLEDBSource" };
        var dfUpOut = new DtsxComponentOutput { Id = "401", RefId = "Package\\TargetDFT\\Src.Outputs[Out]", Name = "Out" };
        dfUpOut.OutputColumns.Add(new DtsxPipelineColumn { Id = "402", RefId = "Package\\TargetDFT\\Src.Outputs[Out].Columns[WorkEmail]", Name = "WorkEmail", LineageId = "450", DataType = "wstr", Length = 200 });
        dfUpComp.Outputs.Add(dfUpOut);
        var dfTargetTask = new DtsxExecutable
        {
            DtsId = "{95000000-0000-0000-0000-000000000020}",
            RefId = "Package\\TargetDFT",
            ObjectName = "TargetDFT",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline { Version = "1", Components = [dfUpComp] },
        };
        dfTargetPkg.Executables.Add(dfTargetTask);
        var dfTargetSidecar = new VariaLayoutSidecar { PackageName = "DfScriptTarget" };

        var dfInst = BlueprintInstantiator.InstantiateDataFlow(
            dfTargetPkg,
            dfTargetTask,
            loadedDfBp,
            new BlueprintInstantiationOptions
            {
                VariableBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) { ["RegionCode"] = "User::ProdRegion" },
                InputColumnBindings = new Dictionary<string, BlueprintInputColumnBinding>(StringComparer.OrdinalIgnoreCase)
                {
                    ["CustomerEmail"] = new BlueprintInputColumnBinding("400", "401", "450", "WorkEmail", "wstr", 200),
                },
            },
            dfTargetSidecar,
            solRoot);

        var scBinding = dfInst.AddedScriptBindings.Values.Single();
        var scTargetDir = Path.Combine(solRoot, scBinding.SourcePath.Replace('/', Path.DirectorySeparatorChar));
        var scLocalManifest = SsisScriptManifestSerializer.Parse(File.ReadAllText(Path.Combine(scTargetDir, SsisScriptManifest.FileName), Encoding.UTF8));
        var scDtsVarsPath = Path.Combine(scTargetDir, "DtsVariables.g.cs");
        var scBufferPath = Path.Combine(scTargetDir, "BufferWrapper.g.cs");
        var scCompWrapperPath = Path.Combine(scTargetDir, "ComponentWrapper.g.cs");

        check(scLocalManifest.Packages.Any(p => p.Id == "Humanizer.Core")
            && scLocalManifest.VstaProjectName == scBinding.ProjectName
            && scLocalManifest.VstaProjectName != scOrigVsta,
            "Data Flow embedded ScriptComponent preserves NuGet packages and allocates fresh SC_ VstaProjectName");
        check(File.Exists(scDtsVarsPath) && File.Exists(scBufferPath) && File.Exists(scCompWrapperPath),
            "Blueprint instantiation generates DtsVariables.g.cs, BufferWrapper.g.cs, and ComponentWrapper.g.cs for local ScriptComponent");
        var scBufferCode = File.ReadAllText(scBufferPath, Encoding.UTF8);
        var scCompWrapperCode = File.ReadAllText(scCompWrapperPath, Encoding.UTF8);
        check(scBufferCode.Contains($"namespace {scBinding.ProjectName}", StringComparison.Ordinal)
            && scBufferCode.Contains("public string NormalizedEmail", StringComparison.Ordinal)
            && scCompWrapperCode.Contains($"namespace {scBinding.ProjectName}", StringComparison.Ordinal)
            && scCompWrapperCode.Contains("public string ProdRegion", StringComparison.Ordinal),
            "Generated ScriptComponent wrappers reflect fresh SC_ namespace, synchronous output columns, and rebound target variables");

        // =====================================================================
        // 3. Linked shared script contract bindings preservation & rebinding
        //    (Control Flow ScriptTask + Data Flow ScriptComponent + swap safety)
        // =====================================================================
        var sharedTaskDir = Path.Combine(solRoot, "shared-scripts", "SharedContractTask");
        Directory.CreateDirectory(sharedTaskDir);
        File.WriteAllText(Path.Combine(sharedTaskDir, "ScriptMain.cs"), "public class SharedContractTask { public void Execute() {} }\n", Utf8NoBom);
        File.WriteAllText(Path.Combine(sharedTaskDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(new SsisScriptManifest
        {
            Kind = "scriptTask",
            IsShared = true,
            VstaProjectName = null,
            TargetServerVersion = null,
            Tier = "tierA",
        }), Utf8NoBom);

        var sharedCompDir = Path.Combine(solRoot, "shared-scripts", "SharedContractComp");
        Directory.CreateDirectory(sharedCompDir);
        File.WriteAllText(Path.Combine(sharedCompDir, "main.cs"), "public class SharedContractComp {}\n", Utf8NoBom);
        File.WriteAllText(Path.Combine(sharedCompDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(new SsisScriptManifest
        {
            Kind = "scriptComponent",
            IsShared = true,
            VstaProjectName = null,
            TargetServerVersion = null,
            Tier = "tierB",
        }), Utf8NoBom);

        // 3a. Control Flow linked ScriptTask with VariableBindings (including swapped User::A <-> User::B)
        var linkedTaskSrcPkg = new DtsxPackage { ObjectName = "LinkedTaskSrc", RefId = "Package" };
        var linkedStProj = new ScriptTaskProject { ProjectName = "ST_cccccccccccccccccccccccccccccccc", Language = "CSharp" };
        linkedStProj.ReadOnlyVariables.Add("User::A");
        linkedStProj.ReadWriteVariables.Add("User::B");
        var linkedStExec = new DtsxExecutable
        {
            DtsId = "{95000000-0000-0000-0000-000000000030}",
            RefId = "Package\\Linked Contract Task",
            ObjectName = "Linked Contract Task",
            CreationName = "Microsoft.ScriptTask",
            ExecutableType = "Microsoft.ScriptTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData", ScriptTaskProjectCodec.ToElement(linkedStProj, includeBinaries: false)),
        };
        linkedTaskSrcPkg.Executables.Add(linkedStExec);
        var linkedTaskSrcSidecar = new VariaLayoutSidecar { PackageName = "LinkedTaskSrc" };
        linkedTaskSrcSidecar.Scripts[linkedStExec.DtsId] = new VariaScriptBinding(
            Kind: "scriptTask",
            TargetId: linkedStExec.DtsId,
            ProjectName: linkedStProj.ProjectName,
            SourcePath: "shared-scripts/SharedContractTask",
            Tier: "tierA",
            IsLinked: true,
            VariableBindings: new SortedDictionary<string, string>(StringComparer.Ordinal)
            {
                ["Env"] = "$Project::SrcEnv",
                ["First"] = "User::A",
                ["Second"] = "User::B",
                ["OnlyInBinding"] = "User::ExtraSrcVar",
            });

        var linkedTaskExp = BlueprintExporter.ExportControlFlow(
            linkedTaskSrcPkg,
            [linkedStExec.DtsId],
            new BlueprintExportOptions("LinkedContractTaskBp"),
            linkedTaskSrcSidecar,
            solRoot);
        BlueprintStore.SaveBlueprint(solRoot, linkedTaskExp.Manifest, linkedTaskExp.FragmentXml, linkedTaskExp.Layout, linkedTaskExp.EmbeddedScriptFiles);
        var loadedLinkedTaskBp = BlueprintStore.LoadBlueprint(solRoot, "LinkedContractTaskBp");

        check(loadedLinkedTaskBp.Manifest.Scripts is { Count: 1 }
            && loadedLinkedTaskBp.Manifest.Scripts[0].VariableBindings?["Env"] == "$Project::SrcEnv"
            && loadedLinkedTaskBp.Manifest.Scripts[0].VariableBindings?["OnlyInBinding"] == "User::ExtraSrcVar",
            "BlueprintScriptRef round-trips linked script VariableBindings through BlueprintStore");

        var linkedTaskTargetPkg = new DtsxPackage { ObjectName = "LinkedTaskTarget", RefId = "Package" };
        var linkedTaskTargetSidecar = new VariaLayoutSidecar { PackageName = "LinkedTaskTarget" };
        var linkedTaskInst = BlueprintInstantiator.InstantiateControlFlow(
            linkedTaskTargetPkg,
            loadedLinkedTaskBp,
            new BlueprintInstantiationOptions
            {
                ParameterBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                {
                    ["SrcEnv"] = "$Project::ProdEnv",
                },
                VariableBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                {
                    ["A"] = "User::B",
                    ["B"] = "User::A",
                    ["ExtraSrcVar"] = "User::ExtraTargetVar",
                },
            },
            linkedTaskTargetSidecar,
            solRoot);

        var instLinkedTaskBinding = linkedTaskInst.AddedScriptBindings.Values.Single();
        var instLinkedStProj = ScriptTaskProjectCodec.Read(linkedTaskInst.AddedExecutables[0]);
        check(instLinkedTaskBinding.IsLinked == true
            && instLinkedTaskBinding.SourcePath == "shared-scripts/SharedContractTask"
            && instLinkedTaskBinding.VariableBindings?["Env"] == "$Project::ProdEnv"
            && instLinkedTaskBinding.VariableBindings?["First"] == "User::B"
            && instLinkedTaskBinding.VariableBindings?["Second"] == "User::A"
            && instLinkedTaskBinding.VariableBindings?["OnlyInBinding"] == "User::ExtraTargetVar"
            && instLinkedStProj.ReadOnlyVariables.SequenceEqual(["User::B"])
            && instLinkedStProj.ReadWriteVariables.SequenceEqual(["User::A"]),
            "Linked ScriptTask blueprint preserves and single-pass rebinds VariableBindings (including swaps) without polluting shared folder");
        check(!Directory.EnumerateFiles(sharedTaskDir, "*.g.cs").Any(),
            "Linked shared-scripts/ folder never receives *.g.cs wrappers on Blueprint instantiation");

        // 3b. Data Flow linked ScriptComponent with VariableBindings, InputColumnBindings, and OutputColumnBindings
        var linkedScComp = new DtsxPipelineComponent
        {
            Id = "4",
            RefId = "Package\\DFT\\Linked Comp",
            Name = "Linked Comp",
            ComponentClassId = "Microsoft.ManagedComponentHost",
        };
        var linkedScProj = new ScriptComponentProject { VstaProjectName = "SC_dddddddddddddddddddddddddddddddd", Language = "CSharp" };
        linkedScProj.ReadOnlyVariables.Add("$Project::SrcDomain");
        linkedScProj.ReadWriteVariables.Add("User::A");
        ScriptComponentCodec.Write(linkedScComp, linkedScProj, includeBinaries: false);
        var linkedScIn = new DtsxComponentInput { Id = "5", RefId = "Package\\DFT\\Linked Comp.Inputs[Input 0]", Name = "Input 0" };
        linkedScIn.InputColumns.Add(new DtsxPipelineColumn
        {
            Id = "6",
            RefId = "Package\\DFT\\Linked Comp.Inputs[Input 0].Columns[CustomerEmail]",
            Name = "CustomerEmail",
            CachedName = "CustomerEmail",
            LineageId = "10",
            DataType = "wstr",
            Length = 200,
        });
        linkedScComp.Inputs.Add(linkedScIn);
        var linkedScOut = new DtsxComponentOutput { Id = "7", RefId = "Package\\DFT\\Linked Comp.Outputs[Output 0]", Name = "Output 0", SynchronousInputId = "5" };
        linkedScOut.OutputColumns.Add(new DtsxPipelineColumn
        {
            Id = "8",
            RefId = "Package\\DFT\\Linked Comp.Outputs[Output 0].Columns[NormalizedEmail]",
            Name = "NormalizedEmail",
            LineageId = "20",
            DataType = "wstr",
            Length = 200,
        });
        linkedScComp.Outputs.Add(linkedScOut);

        var linkedDfSrcPkg = new DtsxPackage { ObjectName = "LinkedDfSrc", RefId = "Package" };
        var linkedDfSrcTask = new DtsxExecutable
        {
            DtsId = "{95000000-0000-0000-0000-000000000040}",
            RefId = "Package\\DFT",
            ObjectName = "DFT",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline { Version = "1", Components = [linkedScComp] },
        };
        linkedDfSrcPkg.Executables.Add(linkedDfSrcTask);
        var linkedDfSrcSidecar = new VariaLayoutSidecar { PackageName = "LinkedDfSrc" };
        linkedDfSrcSidecar.Scripts[linkedScComp.RefId] = new VariaScriptBinding(
            Kind: "scriptComponent",
            TargetId: linkedScComp.RefId,
            ProjectName: linkedScProj.VstaProjectName,
            SourcePath: "shared-scripts/SharedContractComp",
            Tier: "tierB",
            IsLinked: true,
            VariableBindings: new SortedDictionary<string, string>(StringComparer.Ordinal)
            {
                ["Domain"] = "$Project::SrcDomain",
                ["Toggle"] = "User::A",
            },
            InputColumnBindings: new SortedDictionary<string, string>(StringComparer.Ordinal)
            {
                ["RawEmail"] = "CustomerEmail",
                ["RawEmailLineage"] = "10",
            },
            OutputColumnBindings: new SortedDictionary<string, string>(StringComparer.Ordinal)
            {
                ["CleanEmail"] = "NormalizedEmail",
                ["CleanEmailLineage"] = "20",
            });

        var linkedDfExp = BlueprintExporter.ExportDataFlow(
            linkedDfSrcPkg,
            linkedDfSrcTask,
            [linkedScComp.RefId],
            new BlueprintExportOptions("LinkedContractCompBp"),
            linkedDfSrcSidecar,
            solRoot);
        BlueprintStore.SaveBlueprint(solRoot, linkedDfExp.Manifest, linkedDfExp.FragmentXml, linkedDfExp.Layout, linkedDfExp.EmbeddedScriptFiles);
        var loadedLinkedDfBp = BlueprintStore.LoadBlueprint(solRoot, "LinkedContractCompBp");

        var linkedDfTargetPkg = new DtsxPackage { ObjectName = "LinkedDfTarget", RefId = "Package" };
        var linkedUpComp = new DtsxPipelineComponent { Id = "400", RefId = "Package\\TargetDFT\\Contacts", Name = "Contacts", ComponentClassId = "Microsoft.OLEDBSource" };
        var linkedUpOut = new DtsxComponentOutput { Id = "401", RefId = "Package\\TargetDFT\\Contacts.Outputs[Out]", Name = "Out" };
        linkedUpOut.OutputColumns.Add(new DtsxPipelineColumn { Id = "402", RefId = "Package\\TargetDFT\\Contacts.Outputs[Out].Columns[WorkEmail]", Name = "WorkEmail", LineageId = "450", DataType = "wstr", Length = 200 });
        linkedUpComp.Outputs.Add(linkedUpOut);
        var linkedDfTargetTask = new DtsxExecutable
        {
            DtsId = "{95000000-0000-0000-0000-000000000050}",
            RefId = "Package\\TargetDFT",
            ObjectName = "TargetDFT",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline { Version = "1", Components = [linkedUpComp] },
        };
        linkedDfTargetPkg.Executables.Add(linkedDfTargetTask);
        var linkedDfTargetSidecar = new VariaLayoutSidecar { PackageName = "LinkedDfTarget" };

        var linkedDfInst = BlueprintInstantiator.InstantiateDataFlow(
            linkedDfTargetPkg,
            linkedDfTargetTask,
            loadedLinkedDfBp,
            new BlueprintInstantiationOptions
            {
                ParameterBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                {
                    ["SrcDomain"] = "$Project::ProdDomain",
                },
                VariableBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                {
                    ["A"] = "User::B",
                },
                InputColumnBindings = new Dictionary<string, BlueprintInputColumnBinding>(StringComparer.OrdinalIgnoreCase)
                {
                    ["CustomerEmail"] = new BlueprintInputColumnBinding("400", "401", "450", "WorkEmail", "wstr", 200),
                },
            },
            linkedDfTargetSidecar,
            solRoot);

        var instLinkedCompBinding = linkedDfInst.AddedScriptBindings.Values.Single();
        var instLinkedComp = linkedDfInst.AddedComponents.Single();
        var remappedOutLineage = instLinkedComp.Outputs[0].OutputColumns[0].LineageId;
        check(instLinkedCompBinding.IsLinked == true
            && instLinkedCompBinding.SourcePath == "shared-scripts/SharedContractComp"
            && instLinkedCompBinding.VariableBindings?["Domain"] == "$Project::ProdDomain"
            && instLinkedCompBinding.VariableBindings?["Toggle"] == "User::B"
            && instLinkedCompBinding.InputColumnBindings?["RawEmail"] == "WorkEmail"
            && instLinkedCompBinding.InputColumnBindings?["RawEmailLineage"] == "450"
            && instLinkedCompBinding.OutputColumnBindings?["CleanEmail"] == "NormalizedEmail"
            && instLinkedCompBinding.OutputColumnBindings?["CleanEmailLineage"] == remappedOutLineage
            && remappedOutLineage != "20",
            "Linked ScriptComponent blueprint carries over and rebinds VariableBindings, InputColumnBindings (name & lineageId), and OutputColumnBindings");
        check(!Directory.EnumerateFiles(sharedCompDir, "*.g.cs").Any(),
            "Linked shared ScriptComponent folder never receives *.g.cs wrappers on Blueprint instantiation");

        // =====================================================================
        // 4. Uninitialized ScriptTask & ScriptComponent resilience (zero ScriptFormatError)
        // =====================================================================
        var uninitCfPkg = new DtsxPackage { ObjectName = "UninitCfSrc", RefId = "Package" };
        var emptyScriptTask = new DtsxExecutable
        {
            DtsId = "{95000000-0000-0000-0000-000000000060}",
            RefId = "Package\\Brand New Script",
            ObjectName = "Brand New Script",
            CreationName = "Microsoft.ScriptTask",
            ExecutableType = "Microsoft.ScriptTask",
            RawObjectData = null,
        };
        var partialScriptTask = new DtsxExecutable
        {
            DtsId = "{95000000-0000-0000-0000-000000000061}",
            RefId = "Package\\Partial Script",
            ObjectName = "Partial Script",
            CreationName = "Microsoft.ScriptTask",
            ExecutableType = "Microsoft.ScriptTask",
            RawObjectData = new XElement(
                SsisNamespaces.Dts + "ObjectData",
                new XElement("ScriptProject",
                    new XAttribute("Language", "CSharp"),
                    new XAttribute("ReadOnlyVariables", "User::Flag"))),
        };
        uninitCfPkg.Executables.Add(emptyScriptTask);
        uninitCfPkg.Executables.Add(partialScriptTask);

        var uninitCfExp = BlueprintExporter.ExportControlFlow(
            uninitCfPkg,
            [emptyScriptTask.DtsId, partialScriptTask.DtsId],
            new BlueprintExportOptions("UninitScriptTasksBp"),
            sidecar: null,
            solutionRoot: solRoot);
        BlueprintStore.SaveBlueprint(solRoot, uninitCfExp.Manifest, uninitCfExp.FragmentXml, uninitCfExp.Layout, uninitCfExp.EmbeddedScriptFiles);
        var loadedUninitCfBp = BlueprintStore.LoadBlueprint(solRoot, "UninitScriptTasksBp");

        var uninitTargetCfPkg = new DtsxPackage { ObjectName = "UninitCfTarget", RefId = "Package" };
        var uninitTargetCfSidecar = new VariaLayoutSidecar { PackageName = "UninitCfTarget" };
        var uninitCfInst = BlueprintInstantiator.InstantiateControlFlow(
            uninitTargetCfPkg,
            loadedUninitCfBp,
            new BlueprintInstantiationOptions
            {
                VariableBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                {
                    ["Flag"] = "User::ProdFlag",
                },
            },
            uninitTargetCfSidecar,
            solRoot);

        check(uninitCfInst.AddedExecutables.Count == 2
            && uninitCfInst.AddedScriptBindings.Count == 0
            && ScriptTaskProjectCodec.TryRead(uninitCfInst.AddedExecutables[0], out var initShell1)
            && ScriptTaskProjectCodec.TryRead(uninitCfInst.AddedExecutables[1], out var initShell2)
            && initShell1.ProjectName.StartsWith("ST_", StringComparison.Ordinal)
            && initShell2.ProjectName.StartsWith("ST_", StringComparison.Ordinal)
            && initShell1.ProjectName != initShell2.ProjectName
            && initShell2.ReadOnlyVariables.SequenceEqual(["User::ProdFlag"]),
            "Uninitialized ScriptTasks export and instantiate without ScriptFormatError, allocating valid ST_ shells and rebinding variables");

        // Uninitialized Data Flow ScriptComponent (no VSTAProjectName, plus stale BinaryCode property)
        var uninitScComp = new DtsxPipelineComponent
        {
            Id = "10",
            RefId = "Package\\DFT\\Empty Script Comp",
            Name = "Empty Script Comp",
            ComponentClassId = "Microsoft.ManagedComponentHost",
        };
        uninitScComp.Properties.Add(new DtsxComponentProperty { Name = ScriptComponentCodec.UserComponentTypeNamePropertyName, Value = "Microsoft.ScriptComponentHost" });
        uninitScComp.Properties.Add(new DtsxComponentProperty { Name = ScriptComponentCodec.ScriptLanguagePropertyName, Value = "CSharp" });
        uninitScComp.Properties.Add(new DtsxComponentProperty { Name = ScriptComponentCodec.ReadOnlyVariablesPropertyName, Value = "User::DfFlag" });
        uninitScComp.Properties.Add(new DtsxComponentProperty { Name = ScriptComponentCodec.BinaryCodePropertyName, Value = "STALE_BINARY_SHOULD_BE_STRIPPED" });

        var uninitDfSrcPkg = new DtsxPackage { ObjectName = "UninitDfSrc", RefId = "Package" };
        var uninitDfSrcTask = new DtsxExecutable
        {
            DtsId = "{95000000-0000-0000-0000-000000000070}",
            RefId = "Package\\DFT",
            ObjectName = "DFT",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline { Version = "1", Components = [uninitScComp] },
        };
        uninitDfSrcPkg.Executables.Add(uninitDfSrcTask);

        var uninitDfExp = BlueprintExporter.ExportDataFlow(
            uninitDfSrcPkg,
            uninitDfSrcTask,
            [uninitScComp.RefId],
            new BlueprintExportOptions("UninitScriptCompBp"),
            sidecar: null,
            solutionRoot: solRoot);
        check(!uninitDfExp.FragmentXml.Contains("STALE_BINARY_SHOULD_BE_STRIPPED", StringComparison.Ordinal),
            "BlueprintExporter strips BinaryCode from uninitialized ScriptComponent without throwing ScriptFormatError");

        BlueprintStore.SaveBlueprint(solRoot, uninitDfExp.Manifest, uninitDfExp.FragmentXml, uninitDfExp.Layout, uninitDfExp.EmbeddedScriptFiles);
        var loadedUninitDfBp = BlueprintStore.LoadBlueprint(solRoot, "UninitScriptCompBp");

        var uninitDfTargetPkg = new DtsxPackage { ObjectName = "UninitDfTarget", RefId = "Package" };
        var uninitDfTargetTask = new DtsxExecutable
        {
            DtsId = "{95000000-0000-0000-0000-000000000080}",
            RefId = "Package\\TargetDFT",
            ObjectName = "TargetDFT",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline { Version = "1" },
        };
        uninitDfTargetPkg.Executables.Add(uninitDfTargetTask);
        var uninitDfInst = BlueprintInstantiator.InstantiateDataFlow(
            uninitDfTargetPkg,
            uninitDfTargetTask,
            loadedUninitDfBp,
            new BlueprintInstantiationOptions
            {
                VariableBindings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                {
                    ["DfFlag"] = "User::ProdDfFlag",
                },
            },
            sidecar: null,
            solutionRoot: solRoot);

        check(uninitDfInst.AddedComponents.Count == 1
            && uninitDfInst.AddedScriptBindings.Count == 0
            && ScriptComponentCodec.TryRead(uninitDfInst.AddedComponents[0], out var initScShell)
            && initScShell.VstaProjectName.StartsWith("SC_", StringComparison.Ordinal)
            && initScShell.ReadOnlyVariables.SequenceEqual(["User::ProdDfFlag"]),
            "Uninitialized ScriptComponent exports and instantiates without ScriptFormatError, allocating valid SC_ shell and rebinding variables");

        // 5. Reapply cleanup for Control Flow blueprint with nested Data Flow ScriptComponent keyed by RefId, Id, and VstaProjectName
        var cfNestedExp = BlueprintExporter.ExportControlFlow(
            dfSrcPkg,
            [dfSrcTask.DtsId],
            new BlueprintExportOptions("CfWithNestedDfScriptBp", "v1", "1.0.0"),
            dfSrcSidecar,
            solRoot);
        BlueprintStore.SaveBlueprint(solRoot, cfNestedExp.Manifest, cfNestedExp.FragmentXml, cfNestedExp.Layout, cfNestedExp.EmbeddedScriptFiles);
        var nestedTargetPkg = new DtsxPackage { ObjectName = "NestedCleanupTarget", RefId = "Package" };
        var nestedTargetSidecar = new VariaLayoutSidecar { PackageName = "NestedCleanupTarget" };
        var nestedInst = BlueprintInstantiator.InstantiateControlFlow(
            nestedTargetPkg,
            BlueprintStore.LoadBlueprint(solRoot, "CfWithNestedDfScriptBp"),
            new BlueprintInstantiationOptions(),
            nestedTargetSidecar,
            solRoot);
        var instNestedComp = nestedInst.AddedExecutables[0].DataFlow!.Components[0];
        var oldNestedVsta = ScriptComponentCodec.Read(instNestedComp).VstaProjectName;
        // Simulate legacy sidecar bindings keyed by component Id and VstaProjectName
        nestedTargetSidecar.Scripts[instNestedComp.Id] = new VariaScriptBinding("scriptComponent", instNestedComp.Id, oldNestedVsta, "scripts/legacy/id");
        nestedTargetSidecar.Scripts[oldNestedVsta] = new VariaScriptBinding("scriptComponent", oldNestedVsta, oldNestedVsta, "scripts/legacy/vsta");

        var cfNestedExpV2 = BlueprintExporter.ExportControlFlow(
            dfSrcPkg,
            [dfSrcTask.DtsId],
            new BlueprintExportOptions("CfWithNestedDfScriptBp", "v2 updated", "1.0.1"),
            dfSrcSidecar,
            solRoot);
        BlueprintStore.SaveBlueprint(solRoot, cfNestedExpV2.Manifest, cfNestedExpV2.FragmentXml, cfNestedExpV2.Layout, cfNestedExpV2.EmbeddedScriptFiles);

        var reappliedNested = BlueprintUpdater.ReapplyInMemory(solRoot, nestedTargetPkg, nestedTargetSidecar, nestedInst.InstanceId);
        check(!reappliedNested.UpdatedSidecar.Scripts.ContainsKey(instNestedComp.Id)
            && !reappliedNested.UpdatedSidecar.Scripts.ContainsKey(oldNestedVsta)
            && reappliedNested.UpdatedSidecar.Scripts.Count == 1,
            "BlueprintUpdater Control Flow reapply cleans up nested Data Flow script bindings keyed by RefId, Id, and VstaProjectName");
    }

    /// <summary>
    /// Inserts blueprints the way the designer does (expanded DTOs out, one save back) and asks for updates: the trip spells
    /// the XML differently, which is not an edit.
    /// </summary>
    private static async Task RunFreshInsertIsNotALocalEditChecksAsync(Action<bool, string> check, string tempRoot, JsonSerializerOptions json)
    {
        var solRoot = Path.Combine(tempRoot, "fresh-insert");
        Directory.CreateDirectory(solRoot);
        var sqlNs = XNamespace.Get("www.microsoft.com/sqlserver/dts/tasks/sqltask");

        var srcPkg = new DtsxPackage { ObjectName = "FreshSrc", RefId = "Package" };
        var sqlTask = new DtsxExecutable
        {
            DtsId = "{93000000-0000-0000-0000-000000000001}",
            RefId = "Package\\Audit",
            ObjectName = "Audit",
            CreationName = "Microsoft.ExecuteSQLTask",
            ExecutableType = "Microsoft.ExecuteSQLTask",
            RawObjectData = new XElement(
                SsisNamespaces.Dts + "ObjectData",
                new XElement(sqlNs + "SqlTaskData", new XAttribute(sqlNs + "SqlStatementSource", "EXEC dbo.Audit"))),
        };
        var scriptTask = CreateScriptTask("{93000000-0000-0000-0000-000000000002}", "Package\\Hash", "Hash", "ST_33333333333333333333333333333333", "// code");
        var sort = new DtsxPipelineComponent { Id = "10", RefId = "Package\\Load\\Order Rows", Name = "Order Rows", ComponentClassId = "Microsoft.Sort" };
        sort.Inputs.Add(new DtsxComponentInput { Id = "11", RefId = "Package\\Load\\Order Rows.Inputs[In]", Name = "In" });
        var sortOut = new DtsxComponentOutput { Id = "12", RefId = "Package\\Load\\Order Rows.Outputs[Out]", Name = "Out" };
        sortOut.OutputColumns.Add(new DtsxPipelineColumn { Id = "13", RefId = "Package\\Load\\Order Rows.Outputs[Out].Columns[Name]", Name = "Name", LineageId = "13", DataType = "wstr", Length = 50 });
        sort.Outputs.Add(sortOut);
        sort.UnknownAttributes[XName.Get("version")] = "7";
        sort.Properties.Add(new DtsxComponentProperty { Name = "EliminateDuplicates", DataType = "System.Boolean", Value = "false" });
        // The current package format has reference ids only.
        const string deriveRef = "Package\\Load\\Clean Name";
        var derive = new DtsxPipelineComponent { RefId = deriveRef, Name = "Clean Name", ComponentClassId = "Microsoft.DerivedColumn" };
        var deriveIn = new DtsxComponentInput { RefId = $"{deriveRef}.Inputs[In]", Name = "In" };
        deriveIn.InputColumns.Add(new DtsxPipelineColumn { RefId = $"{deriveRef}.Inputs[In].Columns[Name]", CachedName = "Name", LineageId = "13", DataType = "wstr", Length = 50 });
        derive.Inputs.Add(deriveIn);
        var deriveOut = new DtsxComponentOutput { RefId = $"{deriveRef}.Outputs[Out]", Name = "Out", SynchronousInputId = $"{deriveRef}.Inputs[In]" };
        var cleanName = new DtsxPipelineColumn { RefId = $"{deriveRef}.Outputs[Out].Columns[Clean]", Name = "Clean", LineageId = $"{deriveRef}.Outputs[Out].Columns[Clean]", DataType = "wstr", Length = 50 };
        cleanName.UnknownElements.Add(new XElement("properties", new XElement("property", new XAttribute("name", "Expression"), new XAttribute("containsID", "true"), "TRIM(#13)")));
        deriveOut.OutputColumns.Add(cleanName);
        derive.Outputs.Add(deriveOut);
        var srcDft = new DtsxExecutable
        {
            DtsId = "{93000000-0000-0000-0000-000000000003}",
            RefId = "Package\\Load",
            ObjectName = "Load",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline { Version = "1", Components = [sort, derive], Paths = [new DtsxPipelinePath { RefId = "Package\\Load.Paths[Sorted]", Name = "Sorted", StartId = "12", EndId = $"{deriveRef}.Inputs[In]" }] },
        };
        var loop = new DtsxExecutable
        {
            DtsId = "{93000000-0000-0000-0000-000000000004}",
            RefId = "Package\\Each File",
            ObjectName = "Each File",
            CreationName = "STOCK:FOREACHLOOP",
            ExecutableType = "STOCK:FOREACHLOOP",
        };
        loop.UnknownElements.Add(new XElement(SsisNamespaces.Dts + "ForEachEnumerator", new XAttribute(SsisNamespaces.Dts + "CreationName", "Microsoft.ForEachFileEnumerator")));
        loop.Executables.Add(new DtsxExecutable
        {
            DtsId = "{93000000-0000-0000-0000-000000000005}",
            RefId = "Package\\Each File\\Step",
            ObjectName = "Step",
            CreationName = "Microsoft.ExecuteSQLTask",
            ExecutableType = "Microsoft.ExecuteSQLTask",
            RawObjectData = new XElement(sqlTask.RawObjectData!),
        });
        srcPkg.Executables.AddRange([sqlTask, scriptTask, srcDft, loop]);
        foreach (var exported in new[]
        {
            BlueprintExporter.ExportControlFlow(srcPkg, [sqlTask.DtsId, scriptTask.DtsId, loop.DtsId], new BlueprintExportOptions("FreshTasks"), new VariaLayoutSidecar { PackageName = "FreshSrc" }, solRoot),
            BlueprintExporter.ExportDataFlow(srcPkg, srcDft, [sort.RefId, derive.RefId], new BlueprintExportOptions("FreshFlow")),
        })
        {
            BlueprintStore.SaveBlueprint(solRoot, exported.Manifest, exported.FragmentXml, exported.Layout, exported.EmbeddedScriptFiles);
        }

        var pkgPath = Path.Combine(solRoot, "Fresh.dtsx");
        var target = new DtsxPackage { ObjectName = "Fresh", DtsId = "{94000000-0000-0000-0000-000000000001}", RefId = "Package", ProtectionLevel = SsisProtectionLevel.DontSaveSensitive };
        target.Executables.Add(new DtsxExecutable
        {
            DtsId = "{94000000-0000-0000-0000-000000000002}",
            RefId = "Package\\Target Flow",
            ObjectName = "Target Flow",
            CreationName = "Microsoft.Pipeline",
            DataFlow = new DtsxDataFlowPipeline { Version = "1" },
        });
        File.WriteAllText(pkgPath, DtsxSerializer.Write(target, DtsxSaveMode.CleanGit), Utf8NoBom);

        using var dispatcher = new SsisStudioDispatcher();
        async Task<T> Send<T>(string method, object args) =>
            (T)await dispatcher.DispatchAsync("ssisStudio." + method, JsonSerializer.SerializeToElement(args, json), json, CancellationToken.None);
        Task<SsisStudioLoadPackageGraphResult> LoadGraph() => Send<SsisStudioLoadPackageGraphResult>("loadPackageGraph", new SsisStudioLoadPackageGraphArgs(solRoot, pkgPath));
        async Task<bool?> LocalEdits(string blueprint)
        {
            var updates = await Send<SsisStudioBlueprintsCheckUpdatesResult>("blueprints.checkUpdates", new SsisStudioBlueprintsCheckUpdatesArgs(
                RootPath: solRoot, Packages: [new SsisStudioBlueprintUpdatePackageTargetDto("fresh", "Fresh.dtsx", pkgPath)]));
            return updates.Instances.SingleOrDefault(i => i.BlueprintName == blueprint)?.HasLocalEdits;
        }

        var graph = await LoadGraph();
        var tasks = await Send<SsisStudioBlueprintsInstantiateResult>("blueprints.instantiate", new SsisStudioBlueprintsInstantiateArgs(solRoot, pkgPath, "FreshTasks"));
        await Send<SsisStudioSavePackageGraphResult>("savePackageGraph", new SsisStudioSavePackageGraphArgs(
            solRoot, pkgPath, [.. graph.Executables, .. tasks.AddedExecutables!], graph.PrecedenceConstraints, graph.EventHandlers));
        check(await LocalEdits("FreshTasks") == false, "A Control Flow blueprint inserted in the designer and saved has no local edits");

        graph = await LoadGraph();
        await Send<SsisStudioSavePackageGraphResult>("savePackageGraph", new SsisStudioSavePackageGraphArgs(
            solRoot, pkgPath, graph.Executables, graph.PrecedenceConstraints, graph.EventHandlers));
        check(await LocalEdits("FreshTasks") == false, "A second save of the inserted tasks still reports no local edits");

        var flow = await Send<SsisStudioBlueprintsInstantiateResult>("blueprints.instantiate", new SsisStudioBlueprintsInstantiateArgs(
            solRoot, pkgPath, "FreshFlow", TaskId: "Package\\Target Flow", Components: [], Paths: []));
        await Send<SsisStudioSaveDataFlowResult>("saveDataFlow", new SsisStudioSaveDataFlowArgs(
            solRoot,
            pkgPath,
            "Package\\Target Flow",
            flow.DataFlow!.Components.Select(c => new SsisStudioDataFlowComponentEditDto(
                c.Id, c.Name, c.ComponentClassId, c.RefId, c.Description, null, c.Properties, c.Connections, c.InputDetails, c.OutputDetails)).ToList(),
            flow.DataFlow.Paths.Select(p => new SsisStudioDataFlowPathEditDto(p.Id, p.StartId, p.EndId, p.RefId, p.Name)).ToList()));
        check(await LocalEdits("FreshFlow") == false, "A Data Flow blueprint inserted in the designer and saved has no local edits");

        var flowNow = await Send<SsisStudioLoadDataFlowResult>("loadDataFlow", new SsisStudioLoadDataFlowArgs(solRoot, pkgPath, "Package\\Target Flow"));
        await Send<SsisStudioSaveDataFlowResult>("saveDataFlow", new SsisStudioSaveDataFlowArgs(
            solRoot,
            pkgPath,
            "Package\\Target Flow",
            flowNow.Components.Select(c => new SsisStudioDataFlowComponentEditDto(
                c.Id, c.Name == "Clean Name" ? "Clean Name 2" : c.Name, c.ComponentClassId, c.RefId, c.Description, null, c.Properties, c.Connections, c.InputDetails, c.OutputDetails)).ToList(),
            flowNow.Paths.Select(p => new SsisStudioDataFlowPathEditDto(p.Id, p.StartId, p.EndId, p.RefId, p.Name)).ToList()));
        check(await LocalEdits("FreshFlow") == true, "Renaming an inserted component is a local edit");

        // Hashes stored by earlier versions kept the indentation, or the extra declarations as well.
        var saved = DtsxSerializer.Parse(File.ReadAllText(pkgPath, Encoding.UTF8));
        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(solRoot, pkgPath, saved, persistIfSeeded: false);
        var instance = sidecar.BlueprintInstances![tasks.InstanceId];
        foreach (var form in new[] { BlueprintUpdater.SnapshotForm.KeepIndentation, BlueprintUpdater.SnapshotForm.AsWritten })
        {
            var older = BlueprintUpdater.ComputeControlFlowInstanceSnapshotHash(saved, instance.MemberIds, form);
            sidecar.BlueprintInstances[tasks.InstanceId] = instance with { InstanceSnapshotHash = older };
            check(older != instance.InstanceSnapshotHash
                && !BlueprintUpdater.CheckPackageUpdates(solRoot, pkgPath, saved, sidecar, "FreshTasks").Single().HasLocalEdits,
                $"An older snapshot hash ({form}) of unchanged tasks still matches");
        }

        var edited = (await LoadGraph()).Executables;
        var index = edited.FindIndex(e => e.ObjectDataXml?.Contains("EXEC dbo.Audit", StringComparison.Ordinal) == true);
        edited[index] = edited[index] with { ObjectDataXml = edited[index].ObjectDataXml!.Replace("EXEC dbo.Audit", "EXEC dbo.Audit2", StringComparison.Ordinal) };
        await Send<SsisStudioSavePackageGraphResult>("savePackageGraph", new SsisStudioSavePackageGraphArgs(solRoot, pkgPath, edited, graph.PrecedenceConstraints, graph.EventHandlers));
        check(await LocalEdits("FreshTasks") == true, "Changing an inserted task's SQL is a local edit");
    }

    private static DtsxExecutable CreateScriptTask(string dtsId, string refId, string name, string vstaName, string csCode)
    {
        var proj = new ScriptTaskProject { ProjectName = vstaName, Language = "CSharp" };
        proj.ProjectItems.Add(new SsisScriptSourceItem("ScriptMain.cs", csCode));
        proj.BinaryItems.Add(new SsisScriptBinaryItem("ST.dll", [0x4D, 0x5A, 0x90, 0x00]));
        return new DtsxExecutable
        {
            DtsId = dtsId,
            RefId = refId,
            ObjectName = name,
            CreationName = "Microsoft.ScriptTask",
            ExecutableType = "Microsoft.ScriptTask",
            RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData", ScriptTaskProjectCodec.ToElement(proj, includeBinaries: true)),
        };
    }
}
