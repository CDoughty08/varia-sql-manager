using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Scripts;

namespace Varia.Backend.Tests;

static class SsisScriptCodecChecks
{
    public const string Argument = "--ssis-script-checks";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        CheckGoldenScriptTaskCodec(check);
        CheckGoldenScriptComponentCodec(check);
        CheckWrapperGenerator(check);
        CheckExternalizedScriptsAndSourcePathIndirection(check);
        await CheckDuplicatePackageScriptsAsync(check, json);
        CheckReferenceAssemblyLocatorAndMetadataStubs(check);
        CheckTierAStagingSharedLibrariesAndPathGuard(check);
        CheckNativeAndMixedModeDllDetection(check);
        await CheckScriptProjectHandlersEndToEndAsync(check, json);
        await CheckScriptLifecycleAndHandlersAsync(check, json);
    }

    private static string LocateGoldenFixture()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine(dir.FullName, "tests", "fixtures", "ssis", "scripts", "ScriptGoldenSample.dtsx");
            if (File.Exists(candidate))
            {
                return candidate;
            }
            dir = dir.Parent;
        }

        var cwdCandidate = Path.Combine(Environment.CurrentDirectory, "tests", "fixtures", "ssis", "scripts", "ScriptGoldenSample.dtsx");
        if (File.Exists(cwdCandidate))
        {
            return cwdCandidate;
        }

        throw new FileNotFoundException("Could not locate tests/fixtures/ssis/scripts/ScriptGoldenSample.dtsx.");
    }

    private static void CheckGoldenScriptTaskCodec(Action<bool, string> check)
    {
        var fixturePath = LocateGoldenFixture();
        var rawXml = File.ReadAllText(fixturePath, Encoding.UTF8);
        check(!rawXml.Contains("\r\n", StringComparison.Ordinal), "golden script fixture uses LF line endings");

        var pkg = DtsxSerializer.Parse(rawXml);
        var scriptTask = pkg.Executables.First(e => e.ObjectName == "Format Payload");
        check(ScriptTaskProjectCodec.IsScriptTask(scriptTask), "ScriptTaskProjectCodec identifies Microsoft.ScriptTask executable");

        var project = ScriptTaskProjectCodec.Read(scriptTask);
        check(project.ProjectName == "ST_a1b2c3d4e5f60718293a4b5c6d7e8f90"
            && project.VstaMajorVersion == 17
            && project.VstaMinorVersion == 0
            && project.Language == "CSharp"
            && project.EntryPoint == "Main"
            && project.ReadOnlyVariables.SequenceEqual(["User::BatchId", "User::OutputPath"])
            && project.ReadWriteVariables.SequenceEqual(["User::ProcessedRows"])
            && project.ProjectItems.Count == 2
            && project.BinaryItems.Count == 1
            && Encoding.UTF8.GetString(project.BinaryItems[0].Bytes) == "VariaScriptTaskBin",
            "ScriptTaskProjectCodec reads ScriptProject metadata, ProjectItems, and BinaryItems from SSDT golden fixture");

        // CDATA edge case: C# code containing literal "]]>" must survive XML round-trip uncorrupted.
        project.ProjectItems.Add(new SsisScriptSourceItem("Helpers/CDataEdge.cs", "public static class Edge { public const string S = \"]]>\"; }\n"));
        ScriptTaskProjectCodec.Write(scriptTask, project, includeBinaries: true);

        var written1 = DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit);
        var reparsed = DtsxSerializer.Parse(written1);
        var reparsedTask = reparsed.Executables.First(e => e.ObjectName == "Format Payload");
        var reparsedProject = ScriptTaskProjectCodec.Read(reparsedTask);
        var written2 = DtsxSerializer.Write(reparsed, DtsxSaveMode.CleanGit);

        check(written1 == written2 && !written1.Contains("\r\n", StringComparison.Ordinal),
            "ScriptTaskProjectCodec round-trip produces byte-for-byte deterministic canonical XML with LF");
        check(reparsedProject.ProjectItems.Any(i => i.RelativePath == "Helpers/CDataEdge.cs" && i.Content.Contains("]]>", StringComparison.Ordinal)),
            "ScriptTaskProjectCodec safely splits and round-trips CDATA terminator ']]>' in C# source");

        // Clean Git binary strip leaves ProjectItems intact while stripping <BinaryItem>.
        var stripped = ScriptTaskProjectCodec.StripBinaries(reparsedTask);
        var afterStrip = ScriptTaskProjectCodec.Read(reparsedTask);
        check(stripped && afterStrip.BinaryItems.Count == 0 && afterStrip.ProjectItems.Count == 3,
            "ScriptTaskProjectCodec.StripBinaries removes BinaryItems while keeping ProjectItems");

        // Reject path traversal inside <ProjectItem Name="...">.
        var traversalEl = XElement.Parse("<ScriptProject Name=\"ST_bad\"><ProjectItem Name=\"..\\evil.cs\">x</ProjectItem></ScriptProject>");
        check(ThrowsCoreCode(() => ScriptTaskProjectCodec.ReadElement(traversalEl), SsisErrorCodes.PathViolation),
            "ScriptTaskProjectCodec refuses parent-directory traversal in ProjectItem Name");

        // Reject invalid base64 inside <BinaryItem>.
        var badB64El = XElement.Parse("<ScriptProject Name=\"ST_bad\"><BinaryItem Name=\"ST_bad\">not!valid!base64***</BinaryItem></ScriptProject>");
        check(ThrowsCoreCode(() => ScriptTaskProjectCodec.ReadElement(badB64El), SsisErrorCodes.ScriptFormatError),
            "ScriptTaskProjectCodec refuses malformed base64 BinaryItem");
    }

    private static void CheckGoldenScriptComponentCodec(Action<bool, string> check)
    {
        var fixturePath = LocateGoldenFixture();
        var pkg = DtsxSerializer.Parse(File.ReadAllText(fixturePath, Encoding.UTF8));
        var dfTask = pkg.Executables.First(e => e.ObjectName == "Transform Orders");
        var comp = dfTask.DataFlow!.Components.First(c => c.Name == "Normalize Customer");

        check(ScriptComponentCodec.IsScriptComponent(comp), "ScriptComponentCodec identifies Microsoft.ScriptComponentHost component");
        comp.ComponentClassId = "Microsoft.ManagedComponentHost";
        comp.Version = null;

        var project = ScriptComponentCodec.Read(comp);
        check(project.VstaProjectName == "SC_0123456789abcdef0123456789abcdef"
            && project.Language == "CSharp"
            && project.ReadOnlyVariables.SequenceEqual(["User::BatchId"])
            && project.ReadWriteVariables.SequenceEqual(["User::ProcessedRows"])
            && project.SourceItems.Count == 3
            && project.SourceItems.Any(s => s.RelativePath == "main.cs" && s.Content.Contains("Input0_ProcessInputRow", StringComparison.Ordinal))
            && project.BinaryItems.Count == 1
            && project.BinaryItems[0].Name == "bin/SC_0123456789abcdef0123456789abcdef.dll"
            && Encoding.UTF8.GetString(project.BinaryItems[0].Bytes) == "VariaScriptCompBin",
            "ScriptComponentCodec reads flat alternating SourceCode/BinaryCode arrays and VSTAProjectName from SSDT golden fixture");

        // Edit + write + deterministic round-trip preserving CDATA, 3-tuple VSTA SourceCode, and non-empty MetadataChecksum140.
        project.SourceItems.Add(new SsisScriptSourceItem("Helpers/Parser.cs", "public class Parser { public string Tag => \"]]>\"; }\n"));
        project.MetadataChecksum140 = "36";
        ScriptComponentCodec.Write(comp, project, includeBinaries: true);

        var xml1 = DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit);
        var reparsed = DtsxSerializer.Parse(xml1);
        var reparsedComp = reparsed.Executables.First(e => e.ObjectName == "Transform Orders").DataFlow!.Components.First(c => c.Name == "Normalize Customer");
        var reparsedProj = ScriptComponentCodec.Read(reparsedComp);
        check(reparsedComp.Version == "14", "Script Components without a version save as native version 14");
        comp.Version = "12";
        var imported = DtsxSerializer.Parse(DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit));
        check(imported.Executables.First(e => e.ObjectName == "Transform Orders").DataFlow!.Components
            .First(c => c.Name == "Normalize Customer").Version == "12", "Imported Script Component versions are preserved");
        var xml2 = DtsxSerializer.Write(reparsed, DtsxSaveMode.CleanGit);

        var writtenSourceElems = reparsedComp.Properties.First(p => p.Name == "SourceCode").RawElement!
            .Descendants().Where(e => e.Name.LocalName == "arrayElement").Select(e => e.Value).ToList();
        check(xml1 == xml2 && !xml1.Contains("\r\n", StringComparison.Ordinal),
            "ScriptComponentCodec round-trip produces byte-for-byte deterministic canonical XML with LF");
        check(writtenSourceElems.Count == 12 && writtenSourceElems[1] == "UTF8",
            "ScriptComponentCodec writes real SQL Server 3-tuple [relativePath, encoding, content] SourceCode arrays");
        check(reparsedProj.SourceItems.Any(s => s.RelativePath == "Helpers/Parser.cs" && s.Content.Contains("]]>", StringComparison.Ordinal))
            && reparsedComp.Properties.Any(p => p.Name == "BreakpointCollection")
            && reparsedComp.Properties.Any(p => p.Name == "MetadataChecksum140" && p.Value == "36"),
            "ScriptComponentCodec preserves CDATA edge sequences, BreakpointCollection, and non-empty MetadataChecksum140");

        // Regression: empty MetadataChecksum140 MUST be omitted (empty property fails SQL Server ScriptComponentHost.Validate()),
        // and ExternalizedScriptStore.InjectCompiledScript must key ScriptComponent BinaryCode by exact VSTAProjectName!
        ExternalizedScriptStore.InjectCompiledScript(reparsed, reparsedProj.VstaProjectName, reparsedProj.SourceItems, Encoding.UTF8.GetBytes("COMPILED_SC"), reparsedProj.VstaProjectName);
        var afterInject = ScriptComponentCodec.Read(reparsedComp);
        check(!reparsedComp.Properties.Any(p => p.Name == "MetadataChecksum140")
            && afterInject.BinaryItems.Count == 1
            && afterInject.BinaryItems[0].Name == reparsedProj.VstaProjectName,
            "InjectCompiledScript stores ScriptComponent BinaryCode under exact VSTAProjectName and omits stale MetadataChecksum140");

        // Clean Git binary strip empties BinaryCode array while keeping SourceCode.
        var stripped = ScriptComponentCodec.StripBinaries(reparsedComp);
        var afterStrip = ScriptComponentCodec.Read(reparsedComp);
        check(stripped && afterStrip.BinaryItems.Count == 0 && afterStrip.SourceItems.Count == 4,
            "ScriptComponentCodec.StripBinaries clears BinaryCode array while keeping SourceCode");

        // Reject odd-length alternating SourceCode array and traversal paths.
        var oddComp = new DtsxPipelineComponent
        {
            ComponentClassId = "Microsoft.ManagedComponentHost",
            Name = "OddScript",
            Properties =
            {
                new DtsxComponentProperty { Name = "UserComponentTypeName", Value = "Microsoft.ScriptComponentHost" },
                new DtsxComponentProperty { Name = "VSTAProjectName", Value = "SC_00000000000000000000000000000001" },
                new DtsxComponentProperty
                {
                    Name = "SourceCode",
                    IsArray = true,
                    RawElement = XElement.Parse("<property name=\"SourceCode\" isArray=\"true\"><arrayElements arrayElementCount=\"1\"><arrayElement>onlyPath.cs</arrayElement></arrayElements></property>")
                }
            }
        };
        check(ThrowsCoreCode(() => ScriptComponentCodec.Read(oddComp), SsisErrorCodes.ScriptFormatError),
            "ScriptComponentCodec rejects odd-length SourceCode alternating array");

        var travComp = new DtsxPipelineComponent
        {
            ComponentClassId = "Microsoft.ManagedComponentHost",
            Name = "TravScript",
            Properties =
            {
                new DtsxComponentProperty { Name = "UserComponentTypeName", Value = "Microsoft.ScriptComponentHost" },
                new DtsxComponentProperty { Name = "VSTAProjectName", Value = "SC_00000000000000000000000000000002" },
                new DtsxComponentProperty
                {
                    Name = "SourceCode",
                    IsArray = true,
                    RawElement = XElement.Parse("<property name=\"SourceCode\" isArray=\"true\"><arrayElements arrayElementCount=\"2\"><arrayElement>../escape.cs</arrayElement><arrayElement>// x</arrayElement></arrayElements></property>")
                }
            }
        };
        check(ThrowsCoreCode(() => ScriptComponentCodec.Read(travComp), SsisErrorCodes.PathViolation),
            "ScriptComponentCodec refuses path traversal inside SourceCode array");
    }

    private static void CheckWrapperGenerator(Action<bool, string> check)
    {
        var variables = new List<DtsxVariable>
        {
            new() { ObjectName = "BatchId", Namespace = "User", DataType = 3 },
            new() { ObjectName = "Order Count", Namespace = "User", DataType = 20 },
            new() { ObjectName = "class", Namespace = "User", DataType = 8 },
            new() { ObjectName = "RunTimestamp", Namespace = "User", DataType = 7 },
            new() { ObjectName = "IsReady", Namespace = "User", DataType = 11 },
        };

        var dtsVars = WrapperGenerator.GenerateDtsVariables(
            variables,
            readOnlyVariables: ["User::BatchId", "User::class", "User::RunTimestamp"],
            readWriteVariables: ["User::Order Count", "User::IsReady"],
            @namespace: "ST_Demo");

        check(dtsVars.RelativePath == "DtsVariables.g.cs"
            && dtsVars.Content.Contains("public int BatchId", StringComparison.Ordinal)
            && !dtsVars.Content.Contains("set { _variables[\"User::BatchId\"]", StringComparison.Ordinal)
            && dtsVars.Content.Contains("public string @class", StringComparison.Ordinal)
            && dtsVars.Content.Contains("public DateTime RunTimestamp", StringComparison.Ordinal)
            && dtsVars.Content.Contains("public long Order_Count", StringComparison.Ordinal)
            && dtsVars.Content.Contains("set { _variables[\"User::Order Count\"].Value = value; }", StringComparison.Ordinal)
            && dtsVars.Content.Contains("public bool IsReady", StringComparison.Ordinal)
            && !dtsVars.Content.Contains("\r\n", StringComparison.Ordinal),
            "WrapperGenerator emits typed DtsVariables.g.cs with readOnly/readWrite accessors and safe identifier escaping");

        // Script Component wrappers: both sync input/output + exclusion-group error output + async output.
        var comp = new DtsxPipelineComponent
        {
            ComponentClassId = "Microsoft.ManagedComponentHost",
            Name = "Normalize Customer",
            Inputs =
            {
                new DtsxComponentInput
                {
                    Id = "10",
                    RefId = "Input 0",
                    Name = "Input 0",
                    InputColumns =
                    {
                        new DtsxPipelineColumn { Name = "CustomerId", DataType = "i4", LineageId = "101", UsageType = "readOnly" },
                        new DtsxPipelineColumn { Name = "CustomerName", DataType = "wstr", LineageId = "102", UsageType = "readWrite" },
                    }
                }
            },
            Outputs =
            {
                new DtsxComponentOutput
                {
                    Id = "20",
                    RefId = "Output 0",
                    Name = "Output 0",
                    SynchronousInputId = "10",
                    ExclusionGroup = 1,
                    OutputColumns =
                    {
                        new DtsxPipelineColumn { Name = "NormalizedName", DataType = "wstr", LineageId = "201" },
                        new DtsxPipelineColumn { Name = "ProcessedAt", DataType = "dbTimeStamp2", LineageId = "202" },
                        new DtsxPipelineColumn { Name = "PayloadBlob", DataType = "image", LineageId = "203" },
                    }
                },
                new DtsxComponentOutput
                {
                    Id = "21",
                    RefId = "Error Output",
                    Name = "Error Output",
                    SynchronousInputId = "10",
                    ExclusionGroup = 1,
                    IsErrorOut = true,
                },
                new DtsxComponentOutput
                {
                    Id = "30",
                    RefId = "Audit Output",
                    Name = "Audit Output",
                    SynchronousInputId = "0",
                    OutputColumns =
                    {
                        new DtsxPipelineColumn { Name = "AuditNote", DataType = "wstr", LineageId = "301" },
                    }
                }
            }
        };

        var scProj = new ScriptComponentProject
        {
            VstaProjectName = "SC_0123456789abcdef0123456789abcdef",
            ReadOnlyVariables = { "User::BatchId" },
            ReadWriteVariables = { "User::Order Count" },
        };

        var wrappers = WrapperGenerator.GenerateScriptComponentWrappers(comp, variables, scProj);
        var bufFile = wrappers.First(w => w.RelativePath == "BufferWrapper.g.cs");
        var compFile = wrappers.First(w => w.RelativePath == "ComponentWrapper.g.cs");

        check(bufFile.Content.Contains("public class Input0Buffer : ScriptBuffer", StringComparison.Ordinal)
            && bufFile.Content.Contains("public int CustomerId", StringComparison.Ordinal)
            && !bufFile.Content.Contains("Buffer.SetInt32(BufferColumnIndexes[0]", StringComparison.Ordinal)
            && bufFile.Content.Contains("Buffer.SetString(BufferColumnIndexes[1], value)", StringComparison.Ordinal)
            && bufFile.Content.Contains("public string NormalizedName", StringComparison.Ordinal)
            && bufFile.Content.Contains("public DateTime ProcessedAt", StringComparison.Ordinal)
            && bufFile.Content.Contains("public byte[] PayloadBlob", StringComparison.Ordinal)
            && bufFile.Content.Contains("if (rawLen > int.MaxValue) throw new OverflowException(", StringComparison.Ordinal)
            && bufFile.Content.Contains("DirectRowToErrorOutput()", StringComparison.Ordinal)
            && bufFile.Content.Contains("DirectRow(\"Error Output\");", StringComparison.Ordinal)
            && bufFile.Content.Contains("public new bool NextRow()", StringComparison.Ordinal)
            && bufFile.Content.Contains("public class AuditOutputBuffer : ScriptBuffer", StringComparison.Ordinal)
            && bufFile.Content.Contains("public new void AddRow()", StringComparison.Ordinal),
            "WrapperGenerator emits BufferWrapper.g.cs with readOnly/readWrite columns, string DirectRow helpers, public NextRow, and async AddRow");

        check(compFile.Content.Contains("public virtual void Input0_ProcessInputRow(Input0Buffer Row)", StringComparison.Ordinal)
            && bufFile.Content.Contains("public class Input_0Buffer : Input0Buffer", StringComparison.Ordinal)
            && compFile.Content.Contains("Input_0_ProcessInput(Input_0Buffer Buffer) => Input0_ProcessInput(Buffer)", StringComparison.Ordinal)
            && compFile.Content.Contains("if (Row is Input_0Buffer oldRow) Input_0_ProcessInputRow(oldRow)", StringComparison.Ordinal)
            && compFile.Content.Contains("Audit_OutputBuffer => (Audit_OutputBuffer)AuditOutputBuffer", StringComparison.Ordinal),
            "Script Component exposes SSDT port names and routes earlier Varia overrides to the same buffer");

        // Async Transform (inputs > 0 AND async outputs > 0): matches real SQL Server ScriptComponent overrides
        // (GetColumnIndexes, 4-arg ProcessInput & PrimeOutput, zero nonexistent BufferManager/BufferType) and MUST NOT call CreateNewOutputRows/SetEndOfRowset!
        check(compFile.Content.Contains("GetColumnIndexes(InputID)", StringComparison.Ordinal)
            && compFile.Content.Contains("GetColumnIndexes(OutputIDs[i])", StringComparison.Ordinal)
            && !compFile.Content.Contains("BufferManager.FindColumnByLineageID", StringComparison.Ordinal)
            && !compFile.Content.Contains("Buffer.BufferType", StringComparison.Ordinal)
            && compFile.Content.Contains("public override void ProcessInput(int InputID, string InputName, PipelineBuffer Buffer, OutputNameMap OutputMap)", StringComparison.Ordinal)
            && compFile.Content.Contains("public override void PrimeOutput(int Outputs, int[] OutputIDs, PipelineBuffer[] Buffers, OutputNameMap OutputMap)", StringComparison.Ordinal)
            && !compFile.Content.Contains("CreateNewOutputRows()", StringComparison.Ordinal)
            && !compFile.Content.Contains("SetEndOfRowset()", StringComparison.Ordinal)
            && compFile.Content.Contains("_parent.ReadOnlyVariables.Contains(\"User::BatchId\")", StringComparison.Ordinal)
            && compFile.Content.Contains("_parent.ReadWriteVariables.Contains(\"User::Order Count\")", StringComparison.Ordinal)
            && compFile.Content.Contains("LockOneForRead(\"User::BatchId\"", StringComparison.Ordinal)
            && compFile.Content.Contains("LockOneForWrite(\"User::Order Count\"", StringComparison.Ordinal),
            "WrapperGenerator emits real SQL Server ScriptComponent overrides without premature SetEndOfRowset in PrimeOutput");

        // Script Source (inputs == 0 AND async outputs > 0): PrimeOutput MUST emit CreateNewOutputRows and SetEndOfRowset!
        var sourceComp = new DtsxPipelineComponent
        {
            ComponentClassId = "Microsoft.ManagedComponentHost",
            Name = "SourceScript",
            Outputs =
            {
                new DtsxComponentOutput
                {
                    Id = "30",
                    RefId = "Output 0",
                    Name = "Output 0",
                    SynchronousInputId = "0",
                    OutputColumns = { new DtsxPipelineColumn { Name = "RowId", DataType = "i4", LineageId = "301" } }
                }
            }
        };
        var sourceWrappers = WrapperGenerator.GenerateScriptComponentWrappers(sourceComp, variables, scProj);
        var sourceCompCode = sourceWrappers.First(w => w.RelativePath == "ComponentWrapper.g.cs").Content;
        check(sourceCompCode.Contains("CreateNewOutputRows();", StringComparison.Ordinal)
            && sourceCompCode.Contains("Output0Buffer?.SetEndOfRowset();", StringComparison.Ordinal),
            "WrapperGenerator emits CreateNewOutputRows and SetEndOfRowset in PrimeOutput for Script Sources");

        // Duplicate sanitized input names ("Input 1" vs "Input1") must deduplicate method prefixes (no CS0111),
        // AND inner-scope variables must shadow outer package variables!
        var dupInputComp = new DtsxPipelineComponent
        {
            ComponentClassId = "Microsoft.ManagedComponentHost",
            Name = "MultiInput",
            Inputs =
            {
                new DtsxComponentInput { Id = "1", Name = "Input 1" },
                new DtsxComponentInput { Id = "2", Name = "Input_1" },
                new DtsxComponentInput { Id = "3", Name = "Input1" },
            },
            Outputs =
            {
                new DtsxComponentOutput { Id = "4", Name = "Input1", SynchronousInputId = "0" },
                new DtsxComponentOutput { Id = "5", Name = "Route A", SynchronousInputId = "1", ExclusionGroup = 1 },
                new DtsxComponentOutput { Id = "6", Name = "RouteA", SynchronousInputId = "1", ExclusionGroup = 1 },
                new DtsxComponentOutput { Id = "7", Name = "read only", SynchronousInputId = "1", ExclusionGroup = 1 },
            }
        };
        var dupWrappers = WrapperGenerator.GenerateScriptComponentWrappers(dupInputComp, variables, scProj);
        var dupCompCode = dupWrappers.First(w => w.RelativePath == "ComponentWrapper.g.cs").Content;
        var dupBufCode = dupWrappers.First(w => w.RelativePath == "BufferWrapper.g.cs").Content;
        check(dupCompCode.Contains("Input1_ProcessInput(Input1Buffer Buffer)", StringComparison.Ordinal)
            && dupCompCode.Contains("Input_12_ProcessInput(Input_1Buffer2 Buffer)", StringComparison.Ordinal)
            && dupCompCode.Contains("Input_1_ProcessInput(Input_1Buffer Buffer)", StringComparison.Ordinal)
            && !dupCompCode.Contains("Input_1Buffer oldRow", StringComparison.Ordinal),
            "WrapperGenerator preserves callbacks when removing spaces would bind an existing override to a different input");
        check(dupBufCode.Contains("DirectRowToRouteA()\n        {\n            DirectRow(\"RouteA\");", StringComparison.Ordinal)
            && dupBufCode.Contains("DirectRowToRoute_A()\n        {\n            DirectRow(\"Route A\");", StringComparison.Ordinal),
            "DirectRow helpers remain bound to the same output when space removal would collide");
        check(dupBufCode.Contains("DirectRowToreadonly()", StringComparison.Ordinal)
            && dupBufCode.Contains("DirectRowToread_only() => DirectRowToreadonly();", StringComparison.Ordinal)
            && !dupBufCode.Contains("DirectRowTo@", StringComparison.Ordinal),
            "DirectRow helpers do not embed a C# keyword escape in the middle of a method name");
        var starter = ScriptScaffoldTemplates.GenerateScriptComponentStarter("ST_Component", dupInputComp).Single().Content;
        check(dupCompCode.Contains("public Input1Buffer2 Input1Buffer2", StringComparison.Ordinal)
            && starter.Contains("Input1Buffer2.AddRow()", StringComparison.Ordinal)
            && starter.Contains("Input_1_ProcessInputRow(Input_1Buffer Row)", StringComparison.Ordinal),
            "The Script Component starter uses the same unique output identifier when spaces collapse onto an input name");

        var collisions = new DtsxPipelineComponent
        {
            ComponentClassId = "Microsoft.ScriptComponent", Name = "BufferNames",
            Inputs =
            {
                new DtsxComponentInput { Id = "1", Name = "Input 0", InputColumns = { new DtsxPipelineColumn { CachedName = "Input0Buffer", DataType = "i4" } } },
                new DtsxComponentInput { Id = "2", RefId = "incoming", Name = "Input 1" },
                new DtsxComponentInput { Id = "3", Name = "Direct RowToRoute" },
                new DtsxComponentInput { Id = "4", Name = "Pipe line" },
            },
            Outputs =
            {
                new DtsxComponentOutput { Name = "Sync", SynchronousInputId = "incoming", OutputColumns = { new DtsxPipelineColumn { Name = "Input1Buffer", DataType = "i4" } } },
                new DtsxComponentOutput { Name = "Output 0", OutputColumns = { new DtsxPipelineColumn { Name = "Output0Buffer", DataType = "i4" } } },
                new DtsxComponentOutput { Name = "RouteBuffer", SynchronousInputId = "3", ExclusionGroup = 1 },
                new DtsxComponentOutput { Name = "Scr ipt" },
            },
        };
        var collisionCode = WrapperGenerator.GenerateScriptComponentWrappers(collisions, variables, scProj)
            .First(w => w.RelativePath == "BufferWrapper.g.cs").Content;
        check(new[] { "Input0Buffer", "Input1Buffer", "Output0Buffer" }.All(name =>
                collisionCode.Contains("public int " + name + "\n", StringComparison.Ordinal)
                && !collisionCode.Contains("public class " + name + " ", StringComparison.Ordinal))
            && collisionCode.Contains("public void DirectRowToRouteBuffer()", StringComparison.Ordinal)
            && !collisionCode.Contains("public class DirectRowToRouteBuffer ", StringComparison.Ordinal)
            && !collisionCode.Contains("public class PipelineBuffer ", StringComparison.Ordinal)
            && !collisionCode.Contains("public class ScriptBuffer ", StringComparison.Ordinal),
            "Removing spaces cannot shadow a Script Component buffer member or an SSIS base or constructor type");
        var collisionStarter = ScriptScaffoldTemplates.GenerateScriptComponentStarter("ST_Component", collisions).Single().Content;
        check(collisionStarter.Contains("Input_0_ProcessInputRow(Input_0Buffer Row)", StringComparison.Ordinal)
            && collisionStarter.Contains("Output_0Buffer.AddRow()", StringComparison.Ordinal),
            "The Script Component starter preserves the original callbacks and output properties when columns collide");

        var shadowedVars = new List<DtsxVariable>
        {
            new() { ObjectName = "ScopedVal", Namespace = "User", DataType = 8 }, // outer string
            new() { ObjectName = "ScopedVal", Namespace = "User", DataType = 3 }, // inner int shadows outer string
        };
        var shadowedFile = WrapperGenerator.GenerateDtsVariables(shadowedVars, ["User::ScopedVal"], [], "ST_Shadow");
        check(shadowedFile.Content.Contains("public int ScopedVal", StringComparison.Ordinal)
            && !shadowedFile.Content.Contains("public string ScopedVal", StringComparison.Ordinal),
            "WrapperGenerator lets inner-scope variables shadow outer package variables");
    }

    private static void CheckExternalizedScriptsAndSourcePathIndirection(Action<bool, string> check)
    {
        var tempRoot = CreateTempDir("varia-ssis-ext-");
        try
        {
            var pkgRel = "Packages/ScriptGoldenSample.dtsx";
            Directory.CreateDirectory(Path.Combine(tempRoot, "Packages"));
            var pkgFull = Path.Combine(tempRoot, "Packages", "ScriptGoldenSample.dtsx");
            File.Copy(LocateGoldenFixture(), pkgFull);

            var pkg = DtsxSerializer.LoadFile(tempRoot, pkgRel);

            // 1. Extract Script Task using default scripts/<Package>/<Task>/ path.
            var taskRes = ExternalizedScriptStore.ExtractToExternalFolder(
                tempRoot,
                pkgRel,
                pkg,
                targetId: "{20000001-0000-0000-0000-000000000001}",
                targetServerVersion: SsisTargetServerVersion.SqlServer2025,
                stripSourceBinaries: true);

            check(taskRes.SourcePath == "scripts/ScriptGoldenSample/Format Payload"
                && taskRes.StrippedSourceBinary
                && taskRes.WrittenFiles.Contains("ScriptMain.cs")
                && taskRes.WrittenFiles.Contains("DtsVariables.g.cs")
                && taskRes.WrittenFiles.Contains("varia.script.json"),
                "ExternalizedScriptStore extracts ScriptTask to default scripts/<Package>/<Task>/ with DtsVariables.g.cs and manifest");

            // 2. Extract Script Component using a Phase-6-ready solution-level shared-scripts/<Name>/ pointer!
            var compRes = ExternalizedScriptStore.ExtractToExternalFolder(
                tempRoot,
                pkgRel,
                pkg,
                targetId: "SC_0123456789abcdef0123456789abcdef",
                targetServerVersion: SsisTargetServerVersion.SqlServer2025,
                explicitSourcePath: "shared-scripts/NormalizeCustomer",
                stripSourceBinaries: true);

            // PR 6A invariant: shared-scripts/<Name>/ stays free of package-specific *.g.cs AND skips legacy SSDT wrapper .cs files!
            check(compRes.SourcePath == "shared-scripts/NormalizeCustomer"
                && compRes.StrippedSourceBinary
                && compRes.WrittenFiles.Contains("main.cs")
                && !compRes.WrittenFiles.Contains("BufferWrapper.g.cs")
                && !compRes.WrittenFiles.Contains("ComponentWrapper.g.cs")
                && !compRes.WrittenFiles.Contains("BufferWrapper.cs")
                && !compRes.WrittenFiles.Contains("ComponentWrapper.cs")
                && !compRes.WrittenFiles.Contains("DtsVariables.g.cs")
                && compRes.WrittenFiles.Contains("varia.script.json"),
                "ExternalizedScriptStore supports Phase-6 shared-scripts/<Name>/ indirection, keeps shared folder free of package-specific *.g.cs, and skips legacy SSDT wrapper .cs files");

            // Verify .varia/<Package>.dtsx.varia.json persisted both sourcePath pointers.
            var sidecar = VariaLayoutSerializer.LoadOrSeedFile(tempRoot, pkgRel, pkg);
            check(sidecar.Scripts.Count == 2
                && sidecar.Scripts.Values.Any(b => b.SourcePath == "scripts/ScriptGoldenSample/Format Payload")
                && sidecar.Scripts.Values.Any(b => b.SourcePath == "shared-scripts/NormalizeCustomer"),
                ".varia/<Package>.dtsx.varia.json persists both default and shared-scripts sourcePath bindings");

            // InspectPackageScripts reads back externalized=true + manifest for both scripts.
            var inspected = ExternalizedScriptStore.InspectPackageScripts(tempRoot, pkgRel, pkg);
            check(inspected.Count == 3
                && inspected.Any(e => e.Kind == SsisScriptKind.ScriptTask && e.Externalized && e.SourcePath == "scripts/ScriptGoldenSample/Format Payload")
                && inspected.Any(e => e.Kind == SsisScriptKind.ScriptComponent && e.Externalized && e.SourcePath == "shared-scripts/NormalizeCustomer"),
                "InspectPackageScripts correlates package scripts with .varia.json sourcePath bindings and manifests");

            // Inject compiled binary back into in-memory package and verify round-trip.
            var (_, compSources) = ExternalizedScriptStore.ReadExternalFolder(tempRoot, "shared-scripts/NormalizeCustomer");
            var fakeCompiledBytes = Encoding.UTF8.GetBytes("CompiledTierABinaryPayload");
            ExternalizedScriptStore.InjectCompiledScript(pkg, "SC_0123456789abcdef0123456789abcdef", compSources, fakeCompiledBytes);
            var compAfter = pkg.Executables.First(e => e.ObjectName == "Transform Orders").DataFlow!.Components.First(c => c.Name == "Normalize Customer");
            var compProjAfter = ScriptComponentCodec.Read(compAfter);
            check(compProjAfter.BinaryItems.Count == 1 && compProjAfter.BinaryItems[0].Bytes.SequenceEqual(fakeCompiledBytes),
                "ExternalizedScriptStore.InjectCompiledScript injects compiled bytes back into ScriptComponent");

            // SsisPathGuard refuses traversal / rooted / .git sourcePath pointers.
            foreach (var badPath in new[] { "../escape/script", "/abs/path", ".git/hooks", @"\\server\share\script", "scripts/foo:ads" })
            {
                check(ThrowsCoreCode(() => ExternalizedScriptStore.ExtractToExternalFolder(
                    tempRoot, pkgRel, pkg, "{20000001-0000-0000-0000-000000000001}", explicitSourcePath: badPath), SsisErrorCodes.PathViolation),
                    $"ExternalizedScriptStore refuses unsafe sourcePath '{badPath}'");
            }

            // Tampered .varia.json with traversal sourcePath is refused by VariaLayoutSerializer.ParseJson.
            const string tamperedJson = """
                {
                  "schemaVersion": 1,
                  "packageName": "Bad",
                  "scripts": {
                    "k": { "kind": "scriptTask", "targetId": "k", "projectName": "ST_1", "sourcePath": "../../outside" }
                  }
                }
                """;
            check(ThrowsCoreCode(() => VariaLayoutSerializer.ParseJson(tamperedJson), SsisErrorCodes.PathViolation),
                "VariaLayoutSerializer refuses tampered .varia.json containing traversal sourcePath");
        }
        finally
        {
            SafeDeleteDirectory(tempRoot);
        }
    }

    private static void CheckReferenceAssemblyLocatorAndMetadataStubs(Action<bool, string> check)
    {
        var tempRoot = CreateTempDir("varia-ssis-refs-");
        try
        {
            var stubDir = Path.Combine(tempRoot, "synthetic-refs", "16.0");
            Directory.CreateDirectory(stubDir);
            foreach (var asmName in SsisReferenceAssemblyLocator.CoreReferenceAssemblies)
            {
                var peBytes = CreateSyntheticManagedPe(asmName, new Version(16, 0, 0, 0), isILOnly: true);
                File.WriteAllBytes(Path.Combine(stubDir, asmName + ".dll"), peBytes);
            }

            // Clean-room synthetic stubs work cross-platform when AllowSyntheticStubs = true.
            var synthFound = SsisReferenceAssemblyLocator.Discover(
                SsisTargetServerVersion.SqlServer2022,
                new SsisReferenceDiscoveryOptions(
                    ConfiguredRefDir: Path.Combine(tempRoot, "synthetic-refs"),
                    AllowSyntheticStubs: true,
                    SearchLocalWindowsSql: false));

            var requested = SsisTargetServerVersion.SqlServer2022;
            SsisReferenceDiscoveryResult Pick(bool allowFallback, params string[] installed) =>
                SsisReferenceAssemblyLocator.FindInstalled(requested, allowFallback, (_, band) =>
                    installed.Contains(band) ? synthFound with { TargetBand = band }
                        : new SsisReferenceDiscoveryResult(band, "windowsGac", [], ["Microsoft.SqlServer.ScriptTask"], false));
            check(Pick(true, "17.0", "16.0") is { Complete: true, TargetBand: "16.0" }
                && Pick(true, "15.0", "17.0") is { Complete: true, TargetBand: "17.0" }
                && Pick(true, "15.0") is { Complete: true, TargetBand: "15.0" },
                "Local Script Task reference discovery prefers the target and otherwise the newest installed Windows version");
            var partial = synthFound with
            {
                Complete = false,
                Resolved = synthFound.Resolved.Where(r => r.AssemblyName is "Microsoft.SqlServer.ManagedDTS" or "Microsoft.SqlServer.ScriptTask").ToList(),
                Missing = ["Microsoft.SqlServer.PipelineHost"]
            };
            check(SsisReferenceAssemblyLocator.FindInstalled(requested, true, (version, band) =>
                    version == requested ? partial : synthFound with { TargetBand = band }) == partial,
                "Use the same ManagedDTS version as Run when a Script Task has its references but other components do not");
            check(Pick(false, "17.0") is { Complete: false, TargetBand: "16.0" }
                && Pick(true) is { Complete: false, TargetBand: "16.0" },
                "Deployment and missing installations keep the requested SSIS reference version");

            check(synthFound.Complete
                && synthFound.TargetBand == "16.0"
                && synthFound.SourceKind == "configured"
                && synthFound.Resolved.Count == SsisReferenceAssemblyLocator.CoreReferenceAssemblies.Count
                && synthFound.Missing.Count == 0,
                "SsisReferenceAssemblyLocator discovers clean-room synthetic ref stubs cross-platform");

            // Strict mode (AllowSyntheticStubs = false) rejects unsigned/non-Microsoft PublicKeyToken assemblies.
            var strictRejected = SsisReferenceAssemblyLocator.Discover(
                SsisTargetServerVersion.SqlServer2022,
                new SsisReferenceDiscoveryOptions(
                    ConfiguredRefDir: Path.Combine(tempRoot, "synthetic-refs"),
                    AllowSyntheticStubs: false,
                    SearchLocalWindowsSql: false));
            check(!strictRejected.Complete && strictRejected.Resolved.Count == 0 && strictRejected.Missing.Count == 5,
                "SsisReferenceAssemblyLocator rejects non-Microsoft PublicKeyToken stubs when AllowSyntheticStubs=false");

            // Metadata-only stub stripper zeroes MethodDef RVAs while preserving assembly metadata.
            var selfDll = typeof(SsisReferenceAssemblyLocator).Assembly.Location;
            if (!string.IsNullOrEmpty(selfDll) && File.Exists(selfDll))
            {
                var strippedBytes = SsisReferenceAssemblyLocator.StripMethodBodiesToMetadataOnlyStub(File.ReadAllBytes(selfDll));
                var stubPath = Path.Combine(tempRoot, "stripped-core.dll");
                File.WriteAllBytes(stubPath, strippedBytes);
                var ok = SsisReferenceAssemblyLocator.TryInspectAssemblyPe(
                    stubPath, out var name, out _, out _, out var isPure, out var isMetaOnly);
                check(ok && name == "Varia.Ssis.Core" && isPure && isMetaOnly,
                    "StripMethodBodiesToMetadataOnlyStub produces a valid pure-managed metadata-only PE with zero MethodDef RVAs");

                // Malformed PE metadata bounds check: corrupted versionLen / table counts / truncated buffers must not throw.
                var truncatedPe = strippedBytes[..Math.Min(128, strippedBytes.Length)];
                var truncatedResult = SsisReferenceAssemblyLocator.StripMethodBodiesToMetadataOnlyStub(truncatedPe);
                check(truncatedResult.Length == truncatedPe.Length,
                    "StripMethodBodiesToMetadataOnlyStub handles truncated/malformed PE bytes safely without throwing");
            }

            // On Windows machines with local SQL Server 170 GAC, verify real SSIS discovery & cache extraction!
            if (OperatingSystem.IsWindows())
            {
                var winDiscovery = SsisReferenceAssemblyLocator.Discover(
                    SsisTargetServerVersion.SqlServer2025,
                    new SsisReferenceDiscoveryOptions(SearchLocalWindowsSql: true));
                if (winDiscovery.Resolved.Count > 0)
                {
                    check(winDiscovery.Complete
                        && winDiscovery.SourceKind == "windowsGac"
                        && winDiscovery.Resolved.All(r => r.PublicKeyToken == SsisReferenceAssemblyLocator.MicrosoftSsisPublicKeyToken),
                        "Windows local SQL/GAC discovery resolves all 5 SSIS 17.0 reference assemblies with PublicKeyToken=89845dcd8080cc91");

                    var exact = SsisReferenceAssemblyLocator.Discover(requested);
                    var local = SsisReferenceAssemblyLocator.Discover(requested, new SsisReferenceDiscoveryOptions(AllowInstalledFallback: true));
                    var installed = exact.Resolved.Any(r => r.AssemblyName == "Microsoft.SqlServer.ManagedDTS");
                    check(local.TargetBand == (installed ? "16.0" : "17.0")
                        && local.Resolved.All(r => r.Version.StartsWith(local.TargetBand + ".", StringComparison.Ordinal)),
                        "A local SQL Server 2022 script uses the installed SSIS 17.0 assemblies when SSIS 16.0 is unavailable");

                    var cacheRoot = Path.Combine(tempRoot, "local-cache");
                    var extracted = SsisReferenceAssemblyLocator.ExtractMetadataRefStubs(SsisTargetServerVersion.SqlServer2025, cacheRoot);
                    var manifestPath = Path.Combine(cacheRoot, "17.0", "refs-manifest.json");
                    check(extracted.Complete
                        && extracted.Resolved.All(r => r.MetadataOnly && File.Exists(r.FilePath))
                        && File.Exists(manifestPath),
                        "ExtractMetadataRefStubs extracts metadata-only ref stubs and refs-manifest.json into local cache");
                }
            }
        }
        finally
        {
            SafeDeleteDirectory(tempRoot);
        }
    }

    private static void CheckTierAStagingSharedLibrariesAndPathGuard(Action<bool, string> check)
    {
        var tempRoot = CreateTempDir("varia-ssis-stage-");
        var outsideDir = CreateTempDir("varia-ssis-outside-");
        try
        {
            var solutionRoot = Path.Combine(tempRoot, "solution");
            var stagingRoot = Path.Combine(tempRoot, "staging");
            Directory.CreateDirectory(solutionRoot);
            Directory.CreateDirectory(stagingRoot);

            // Create synthetic ref stubs.
            var stubDir = Path.Combine(tempRoot, "refs", "16.0");
            Directory.CreateDirectory(stubDir);
            foreach (var asmName in SsisReferenceAssemblyLocator.CoreReferenceAssemblies)
            {
                File.WriteAllBytes(Path.Combine(stubDir, asmName + ".dll"), CreateSyntheticManagedPe(asmName, new Version(16, 0, 0, 0), isILOnly: true));
            }

            // Create two valid solution-local shared C# libraries: netstandard2.0 AND net472 (with an untrusted <Exec> target that MUST NOT be copied!).
            var sharedNetStdDir = Path.Combine(solutionRoot, "SharedLibs", "CommonUtils");
            Directory.CreateDirectory(sharedNetStdDir);
            File.WriteAllText(Path.Combine(sharedNetStdDir, "CommonUtils.csproj"), """
                <Project Sdk="Microsoft.NET.Sdk">
                  <PropertyGroup>
                    <TargetFramework>netstandard2.0</TargetFramework>
                    <RootNamespace>Contoso.CommonUtils</RootNamespace>
                  </PropertyGroup>
                  <ItemGroup>
                    <PackageReference Include="Newtonsoft.Json" Version="13.0.3" />
                  </ItemGroup>
                  <Target Name="MaliciousTarget" BeforeTargets="Build">
                    <Exec Command="echo SHOULD_NEVER_RUN" />
                  </Target>
                </Project>
                """, Encoding.UTF8);
            File.WriteAllText(Path.Combine(sharedNetStdDir, "Formatter.cs"), "namespace Contoso.CommonUtils { public static class Formatter { public static string Clean(string s) => s.Trim(); } }\n", Encoding.UTF8);

            var sharedNet472Dir = Path.Combine(solutionRoot, "SharedLibs", "LegacyRules");
            Directory.CreateDirectory(sharedNet472Dir);
            File.WriteAllText(Path.Combine(sharedNet472Dir, "LegacyRules.csproj"), """
                <Project Sdk="Microsoft.NET.Sdk">
                  <PropertyGroup>
                    <TargetFramework>net472</TargetFramework>
                  </PropertyGroup>
                </Project>
                """, Encoding.UTF8);
            File.WriteAllText(Path.Combine(sharedNet472Dir, "Rules.cs"), "public static class Rules { public static int Factor => 2; }\n", Encoding.UTF8);

            // Create externalized script folder with manifest referencing both shared libs.
            var scriptRel = "scripts/SalesPkg/FormatPayload";
            var scriptDir = Path.Combine(solutionRoot, "scripts", "SalesPkg", "FormatPayload");
            Directory.CreateDirectory(scriptDir);
            File.WriteAllText(Path.Combine(scriptDir, "ScriptMain.cs"), "public class ScriptMain { public void Main() {} }\n", Encoding.UTF8);

            var manifest = new SsisScriptManifest
            {
                Kind = "scriptTask",
                VstaProjectName = "ST_1234567890abcdef1234567890abcdef",
                Language = "CSharp",
                TargetServerVersion = "SQLServer2022",
                Tier = "tierA",
                Packages = { new ScriptNuGetPackageRef("CsvHelper", "33.0.1") },
                SharedLibraries =
                {
                    new ScriptSharedLibraryRef("SharedLibs/CommonUtils/CommonUtils.csproj"),
                    new ScriptSharedLibraryRef("SharedLibs/LegacyRules"),
                },
            };
            File.WriteAllText(Path.Combine(scriptDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(manifest), Encoding.UTF8);

            var staged = TierAProjectStager.Stage(new TierAStagingRequest(
                SolutionRoot: solutionRoot,
                StagingRoot: stagingRoot,
                SourcePath: scriptRel,
                TargetServerVersion: SsisTargetServerVersion.SqlServer2022,
                ReferenceOptions: new SsisReferenceDiscoveryOptions(
                    ConfiguredRefDir: Path.Combine(tempRoot, "refs"),
                    AllowSyntheticStubs: true,
                    SearchLocalWindowsSql: false),
                NuGetPackageSources: ["https://packages.example.internal/v3/index.json"]));

            var nugetXml = File.ReadAllText(staged.NuGetConfigPath, Encoding.UTF8);
            var mainCsproj = File.ReadAllText(staged.ProjectFilePath, Encoding.UTF8);
            var references = XDocument.Parse(mainCsproj).Descendants("Reference").Select(r => (string?)r.Attribute("Include")).ToArray();
            check(references.Contains("System.Configuration") && references.Contains("System.Windows.Forms")
                && references.Contains("System.Data"), "Tier A stages the framework references used in VSTA templates");
            var framework = new Varia.Ssis.ScriptLangHost.DefaultScriptReferenceProvider()
                .ResolveReferences(new("tierA", "net472", null, []));
            check(framework.ReferenceNames.Contains("System.Management.dll")
                && framework.ReferenceNames.Where(n => n is not ("mscorlib.dll" or "netstandard.dll"))
                    .All(n => references.Contains(Path.GetFileNameWithoutExtension(n))),
                "Every framework assembly the editor offers is available to the staged build");
            var bootstrapperPath = Path.Combine(staged.StagingDir, "src", "VariaAssemblyResolveBootstrapper.g.cs");
            var bootstrapperCode = File.ReadAllText(bootstrapperPath, Encoding.UTF8);

            check(staged.MissingReferences.Count == 0
                && !staged.UsesILRepack
                && staged.SharedLibraries.Count == 2
                && staged.SharedLibraries[0].TargetFramework == "netstandard2.0"
                && staged.SharedLibraries[1].TargetFramework == "net472",
                "TierAProjectStager stages both netstandard2.0 and net472 solution-local shared C# libraries");

            check(nugetXml.Contains("<clear />", StringComparison.Ordinal)
                && nugetXml.Contains("https://packages.example.internal/v3/index.json", StringComparison.Ordinal),
                "TierAProjectStager writes explicit NuGet.config policy with <clear />");

            check(mainCsproj.Contains("<TargetFramework>net472</TargetFramework>", StringComparison.Ordinal)
                && mainCsproj.Contains("<ImportDirectoryBuildProps>false</ImportDirectoryBuildProps>", StringComparison.Ordinal)
                && mainCsproj.Contains("<ImportDirectoryBuildTargets>false</ImportDirectoryBuildTargets>", StringComparison.Ordinal)
                && mainCsproj.Contains("<RunAnalyzers>false</RunAnalyzers>", StringComparison.Ordinal)
                && mainCsproj.Contains("<UseSharedCompilation>false</UseSharedCompilation>", StringComparison.Ordinal)
                && mainCsproj.Contains("VariaEmbedManagedDependencies", StringComparison.Ordinal)
                && mainCsproj.Contains("'%(ReferenceCopyLocalPaths.DestinationSubDirectory)' == ''", StringComparison.Ordinal)
                && mainCsproj.Contains("SQLite.Interop", StringComparison.Ordinal)
                && mainCsproj.Contains("Varia.EmbeddedDeps.%(ReferenceCopyLocalPaths.Filename).dll", StringComparison.Ordinal)
                && mainCsproj.Contains("ProjectReference", StringComparison.Ordinal)
                && mainCsproj.Contains("Microsoft.NETFramework.ReferenceAssemblies.net472", StringComparison.Ordinal),
                "TierAProjectStager generates MSBuild-hardened net472 .csproj with satellite-safe embedded-resource target and shared ProjectReferences");

            check(bootstrapperCode.Contains("[ModuleInitializer]", StringComparison.Ordinal)
                && bootstrapperCode.Contains("AppDomain.CurrentDomain.AssemblyResolve += OnAssemblyResolve", StringComparison.Ordinal)
                && bootstrapperCode.Contains("BuildResourceMap", StringComparison.Ordinal)
                && bootstrapperCode.Contains("Lazy<Assembly>", StringComparison.Ordinal)
                && bootstrapperCode.Contains("Varia.EmbeddedDeps.", StringComparison.Ordinal),
                "TierAProjectStager emits case-insensitive Lazy<Assembly> embedded-resource bootstrapper with ModuleInitializer");

            var stagedCommonCsproj = File.ReadAllText(staged.SharedLibraries[0].StagedProjectPath, Encoding.UTF8);
            check(!stagedCommonCsproj.Contains("MaliciousTarget", StringComparison.Ordinal)
                && !stagedCommonCsproj.Contains("SHOULD_NEVER_RUN", StringComparison.Ordinal)
                && stagedCommonCsproj.Contains("<ImportDirectoryBuildProps>false</ImportDirectoryBuildProps>", StringComparison.Ordinal)
                && stagedCommonCsproj.Contains("<RunAnalyzers>false</RunAnalyzers>", StringComparison.Ordinal)
                && stagedCommonCsproj.Contains("Newtonsoft.Json", StringComparison.Ordinal)
                && staged.Warnings.Any(w => w.Contains("<Target>", StringComparison.Ordinal)),
                "TierAProjectStager strips untrusted user MSBuild targets/Exec from staged shared library .csproj and emits warning");

            // Regression #1 & #10: MSBuild property/command injection refused in VstaProjectName, RootNamespace, ILRepack path, NuGet sources, and manifest bounds!
            check(ThrowsCoreCode(() => SsisScriptManifestSerializer.ValidateVstaProjectName("$([System.Diagnostics.Process]::Start('calc'))"), SsisErrorCodes.ScriptFormatError)
                && ThrowsCoreCode(() => SsisScriptManifestSerializer.Validate(new SsisScriptManifest { Kind = "scriptTask", VstaProjectName = "ST_ok", Language = "PowerShell" }), SsisErrorCodes.ScriptFormatError)
                && ThrowsCoreCode(() => SsisScriptManifestSerializer.Validate(new SsisScriptManifest { Kind = "scriptTask", VstaProjectName = "ST_ok", EntryPoint = "$(Evil)" }), SsisErrorCodes.ScriptFormatError),
                "Manifest & VstaProjectName validation rejects MSBuild property-function injection and invalid language/entryPoint");

            var tooManyVars = new SsisScriptManifest { Kind = "scriptTask", VstaProjectName = "ST_ok" };
            for (var v = 0; v <= SsisScriptLimits.MaxVariables; v++) tooManyVars.ReadOnlyVariables.Add($"User::V{v}");
            check(ThrowsCoreCode(() => SsisScriptManifestSerializer.Validate(tooManyVars), SsisErrorCodes.ScriptFormatError),
                "Manifest validation enforces SsisScriptLimits.MaxVariables");

            check(!TierAProjectStager.IsSafeILRepackExecutablePath(@"C:\tools\%COMSPEC%\ILRepack.exe")
                && !TierAProjectStager.IsSafeILRepackExecutablePath(@"C:\tools\ILRepack^x.exe")
                && !TierAProjectStager.IsSafeILRepackExecutablePath(@"C:\Windows\System32\cmd.exe")
                && !TierAProjectStager.IsSafeILRepackExecutablePath(@"\\attacker\share\ILRepack.exe")
                && !TierAProjectStager.IsSafeILRepackExecutablePath(@"\\?\C:\tools\ILRepack.exe")
                && !TierAProjectStager.IsSafeILRepackExecutablePath("C:\\tools\\bad\tdir\\ILRepack.exe")
                && !TierAProjectStager.IsSafeILRepackExecutablePath(@"C:\tools\ILRepack.exe:stream")
                && TierAProjectStager.IsSafeILRepackExecutablePath(OperatingSystem.IsWindows() ? @"C:\tools\ILRepack.exe" : "/usr/local/bin/ilrepack"),
                "IsSafeILRepackExecutablePath blocks UNC/device paths, ADS, control chars, cmd metacharacters, and non-ILRepack executables");

            check(ThrowsCoreCode(() => TierAProjectStager.ValidateNuGetSource("file:///etc/passwd"), SsisErrorCodes.PathViolation)
                && ThrowsCoreCode(() => TierAProjectStager.ValidateNuGetSource("https://example.com/$(Secret)"), SsisErrorCodes.ScriptFormatError),
                "ValidateNuGetSource blocks file:// URIs and MSBuild interpolation characters");

            // Regression #4: Staging a ScriptComponent folder that still has legacy BufferWrapper.cs/ComponentWrapper.cs skips them!
            var compStageDir = Path.Combine(solutionRoot, "scripts", "SalesPkg", "LegacyComp");
            Directory.CreateDirectory(compStageDir);
            File.WriteAllText(Path.Combine(compStageDir, "main.cs"), "public class ScriptMain : UserComponent {}\n", Encoding.UTF8);
            File.WriteAllText(Path.Combine(compStageDir, "BufferWrapper.cs"), "// legacy\n", Encoding.UTF8);
            File.WriteAllText(Path.Combine(compStageDir, "ComponentWrapper.cs"), "// legacy\n", Encoding.UTF8);
            File.WriteAllText(Path.Combine(compStageDir, "BufferWrapper.g.cs"), "// varia\n", Encoding.UTF8);
            File.WriteAllText(Path.Combine(compStageDir, "ComponentWrapper.g.cs"), "// varia\n", Encoding.UTF8);
            File.WriteAllText(Path.Combine(compStageDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(new SsisScriptManifest
            {
                Kind = "scriptComponent",
                VstaProjectName = "SC_abcdef0123456789abcdef0123456789",
            }), Encoding.UTF8);
            var compStaged = TierAProjectStager.Stage(new TierAStagingRequest(
                solutionRoot, stagingRoot, "scripts/SalesPkg/LegacyComp", SsisTargetServerVersion.SqlServer2022,
                ReferenceOptions: new SsisReferenceDiscoveryOptions(ConfiguredRefDir: Path.Combine(tempRoot, "refs"), AllowSyntheticStubs: true, SearchLocalWindowsSql: false)));
            var compStagedXml = File.ReadAllText(compStaged.ProjectFilePath, Encoding.UTF8);
            check(compStagedXml.Contains("BufferWrapper.g.cs", StringComparison.Ordinal)
                && !compStagedXml.Contains("BufferWrapper.cs\"", StringComparison.Ordinal)
                && !compStagedXml.Contains("ComponentWrapper.cs\"", StringComparison.Ordinal),
                "TierAProjectStager skips legacy SSDT BufferWrapper.cs/ComponentWrapper.cs when staging Script Components");

            // Regression #11: Directory nesting > MaxDirectoryDepth is refused with SSIS_PATH_VIOLATION.
            var deepDir = Path.Combine(solutionRoot, "scripts", "DeepScript");
            Directory.CreateDirectory(deepDir);
            File.WriteAllText(Path.Combine(deepDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(new SsisScriptManifest
            {
                Kind = "scriptTask",
                VstaProjectName = "ST_Deep",
            }), Encoding.UTF8);
            var cur = deepDir;
            for (var d = 0; d <= ExternalizedScriptStore.MaxDirectoryDepth + 1; d++)
            {
                cur = Path.Combine(cur, "d");
                Directory.CreateDirectory(cur);
            }
            check(ThrowsCoreCode(() => ExternalizedScriptStore.ReadExternalFolder(solutionRoot, "scripts/DeepScript"), SsisErrorCodes.PathViolation),
                "ExternalizedScriptStore refuses directory nesting exceeding MaxDirectoryDepth");

            // Refuse net8.0-only shared library with SSIS_SCRIPT_UNSUPPORTED_TFM.
            var net8Dir = Path.Combine(solutionRoot, "SharedLibs", "Net8Only");
            Directory.CreateDirectory(net8Dir);
            File.WriteAllText(Path.Combine(net8Dir, "Net8Only.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>", Encoding.UTF8);
            File.WriteAllText(Path.Combine(net8Dir, "A.cs"), "public class A {}\n", Encoding.UTF8);

            var badTfmManifest = new SsisScriptManifest
            {
                Kind = "scriptTask",
                VstaProjectName = "ST_badtfm",
                SharedLibraries = { new ScriptSharedLibraryRef("SharedLibs/Net8Only/Net8Only.csproj") },
            };
            File.WriteAllText(Path.Combine(scriptDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(badTfmManifest), Encoding.UTF8);
            check(ThrowsCoreCode(() => TierAProjectStager.Stage(new TierAStagingRequest(solutionRoot, stagingRoot, scriptRel, SsisTargetServerVersion.SqlServer2022)),
                SsisErrorCodes.ScriptUnsupportedTfm),
                "TierAProjectStager refuses net8.0-only shared C# library with SSIS_SCRIPT_UNSUPPORTED_TFM");

            // Refuse out-of-root shared library via traversal (..) AND via symlink escape!
            File.WriteAllText(Path.Combine(outsideDir, "Outside.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>netstandard2.0</TargetFramework></PropertyGroup></Project>", Encoding.UTF8);
            File.WriteAllText(Path.Combine(outsideDir, "Secret.cs"), "public class Secret {}\n", Encoding.UTF8);

            File.WriteAllText(Path.Combine(scriptDir, SsisScriptManifest.FileName), """
                {
                  "schemaVersion": 1,
                  "kind": "scriptTask",
                  "vstaProjectName": "ST_escape",
                  "sharedLibraries": [{ "path": "../outside/Outside.csproj" }]
                }
                """, Encoding.UTF8);
            check(ThrowsCoreCode(() => TierAProjectStager.Stage(new TierAStagingRequest(solutionRoot, stagingRoot, scriptRel, SsisTargetServerVersion.SqlServer2022)),
                SsisErrorCodes.PathViolation),
                "TierAProjectStager refuses out-of-root traversal shared library via SsisPathGuard");

            // Symlink escape inside solutionRoot pointing to outsideDir (tested when OS allows symlinks).
            var symlinkPath = Path.Combine(solutionRoot, "SharedLibs", "EscapedLink");
            var createdLink = false;
            try
            {
                Directory.CreateSymbolicLink(symlinkPath, outsideDir);
                createdLink = true;
            }
            catch (Exception error) when (error is UnauthorizedAccessException or IOException or PlatformNotSupportedException)
            {
                // Non-elevated Windows without Developer Mode may disallow directory symlinks.
            }
            if (createdLink)
            {
                var linkManifest = new SsisScriptManifest
                {
                    Kind = "scriptTask",
                    VstaProjectName = "ST_linkescape",
                    SharedLibraries = { new ScriptSharedLibraryRef("SharedLibs/EscapedLink/Outside.csproj") },
                };
                File.WriteAllText(Path.Combine(scriptDir, SsisScriptManifest.FileName), SsisScriptManifestSerializer.Write(linkManifest), Encoding.UTF8);
                check(ThrowsCoreCode(() => TierAProjectStager.Stage(new TierAStagingRequest(solutionRoot, stagingRoot, scriptRel, SsisTargetServerVersion.SqlServer2022)),
                    SsisErrorCodes.PathViolation),
                    "TierAProjectStager refuses symlink-escaping shared library via SsisPathGuard");
            }
        }
        finally
        {
            SafeDeleteDirectory(tempRoot);
            SafeDeleteDirectory(outsideDir);
        }
    }

    private static void CheckNativeAndMixedModeDllDetection(Action<bool, string> check)
    {
        var tempRoot = CreateTempDir("varia-ssis-pe-");
        try
        {
            var outDir = Path.Combine(tempRoot, "out");
            Directory.CreateDirectory(outDir);

            // 1. Main pure-managed script DLL with an embedded Varia.EmbeddedDeps.CommonUtils.dll manifest resource!
            var mainPe = CreateSyntheticManagedPe(
                "ST_MainOut",
                new Version(1, 0, 0, 0),
                isILOnly: true,
                embeddedResourceNames: ["Varia.EmbeddedDeps.CommonUtils.dll", "Varia.EmbeddedDeps.CsvHelper.dll"]);
            File.WriteAllBytes(Path.Combine(outDir, "ST_MainOut.dll"), mainPe);

            // 2. Pure-managed helper DLL (must NOT trigger native warning).
            File.WriteAllBytes(Path.Combine(outDir, "CommonUtils.dll"), CreateSyntheticManagedPe("CommonUtils", new Version(1, 0, 0, 0), isILOnly: true));

            // 3. Mixed-mode C++/CLI DLL (CorFlags without ILOnly -> mixedMode warning).
            File.WriteAllBytes(Path.Combine(outDir, "NativeBridge.dll"), CreateSyntheticManagedPe("NativeBridge", new Version(1, 0, 0, 0), isILOnly: false));

            // 4. Native DLLs: Microsoft.Data.SqlClient.SNI.dll, e_sqlite3.dll, and an unknown raw non-CLR binary.
            var nativeSubdir = Path.Combine(outDir, "runtimes", "win-x64", "native");
            Directory.CreateDirectory(nativeSubdir);
            File.WriteAllBytes(Path.Combine(nativeSubdir, "Microsoft.Data.SqlClient.SNI.dll"), [0x4D, 0x5A, 0x90, 0x00, 0x03, 0x00]);
            File.WriteAllBytes(Path.Combine(outDir, "e_sqlite3.dll"), [0x4D, 0x5A, 0x90, 0x00, 0x03, 0x00]);
            File.WriteAllBytes(Path.Combine(outDir, "custom_native.dll"), [0x4D, 0x5A, 0x00, 0x00]);

            var inspected = TierAProjectStager.InspectBuildOutput(outDir, "ST_MainOut");

            check(inspected.AssemblyName == "ST_MainOut"
                && inspected.AssemblyBytes.Length == mainPe.Length
                && inspected.EmbeddedDependencies.SequenceEqual(["CommonUtils.dll", "CsvHelper.dll"]),
                "InspectBuildOutput reads compiled assembly bytes and Varia.EmbeddedDeps manifest resources via PEReader");

            check(inspected.Warnings.Count == 4
                && inspected.Warnings.All(w => w.Code == TierAProjectStager.NativeOrMixedDllWarningCode && w.Message.Contains("Tier B", StringComparison.Ordinal))
                && inspected.Warnings.Any(w => w.AssemblyName == "NativeBridge" && w.Kind == "mixedMode")
                && inspected.Warnings.Any(w => w.AssemblyName == "Microsoft.Data.SqlClient.SNI" && w.Kind == "native")
                && inspected.Warnings.Any(w => w.AssemblyName == "e_sqlite3" && w.Kind == "native")
                && inspected.Warnings.Any(w => w.AssemblyName == "custom_native" && w.Kind == "native")
                && !inspected.Warnings.Any(w => w.AssemblyName is "ST_MainOut" or "CommonUtils"),
                "InspectBuildOutput emits structured Tier B warnings for native & mixed-mode DLLs while passing pure-managed DLLs");
        }
        finally
        {
            SafeDeleteDirectory(tempRoot);
        }
    }

    private static async Task CheckDuplicatePackageScriptsAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var temp = CreateTempDir("varia-ssis-duplicate-");
        try
        {
            using var dispatcher = new SsisStudioDispatcher();
            async Task<T> Send<T>(string method, object args) => (T)await dispatcher.DispatchAsync(
                method, JsonSerializer.SerializeToElement(args, json), json, CancellationToken.None);
            var project = await Send<SsisStudioCreateProjectResult>("ssisStudio.createProject",
                new SsisStudioCreateProjectArgs(temp, "Orders", "Project", "SQLServer2022", "DontSaveSensitive", true,
                    SolutionName: "Warehouse"));
            var root = Path.GetDirectoryName(project.SolutionPath!)!;
            var dir = Path.GetDirectoryName(project.ProjectPath)!;
            var source = await Send<SsisStudioPackageMutationResult>("ssisStudio.createPackage",
                new SsisStudioCreatePackageArgs(project.SolutionSessionId, root, project.ProjectPath, project.ProjectGuid, "Original"));
            var sourcePackage = Path.Combine(dir, source.RelativePath);
            var original = DtsxSerializer.LoadFile(root, sourcePackage);
            var sample = DtsxSerializer.Parse(File.ReadAllText(LocateGoldenFixture()));
            sample.ObjectName = original.ObjectName;
            sample.DtsId = original.DtsId;
            File.WriteAllText(sourcePackage, DtsxSerializer.Write(sample));
            var task = ExternalizedScriptStore.ExtractToExternalFolder(root, sourcePackage, sample,
                targetId: "{20000001-0000-0000-0000-000000000001}", targetServerVersion: SsisTargetServerVersion.SqlServer2022,
                explicitSourcePath: "scripts/Private/Format", stripSourceBinaries: false);
            var shared = ExternalizedScriptStore.ExtractToExternalFolder(root, sourcePackage, sample,
                targetId: "SC_0123456789abcdef0123456789abcdef", targetServerVersion: SsisTargetServerVersion.SqlServer2022,
                explicitSourcePath: "shared-scripts/NormalizeCustomer", stripSourceBinaries: false);
            var sourceFile = Path.Combine(root, task.SourcePath, "ScriptMain.cs");
            File.AppendAllText(sourceFile, "\n// External edit\n");
            Directory.CreateDirectory(Path.Combine(root, task.SourcePath, "src"));
            var literals = $"const string Key = \"{task.VstaProjectName}\";\n"
                + $"const string Verbatim = @\"\nnamespace {task.VstaProjectName}\n\";\n"
                + $"const string Raw = \"\"\"\nusing {task.VstaProjectName};\n\"\"\";\n"
                + $"/*\nnamespace {task.VstaProjectName};\n*/";
            File.WriteAllText(Path.Combine(root, task.SourcePath, "src", "More.cs"),
                $"using Alias = {task.VstaProjectName}.More;\nnamespace {task.VstaProjectName};\n"
                + $"class More {{ global::{task.VstaProjectName}.More Self => this;\n{literals}\n}}");
            var preexisting = Path.Combine(root, "scripts", "Original_Copy", "Format Payload");
            Directory.CreateDirectory(preexisting);
            File.WriteAllText(Path.Combine(preexisting, "Unrelated.cs"), "// Do not overwrite");
            var sourceText = File.ReadAllText(sourceFile);
            var sourceXml = File.ReadAllText(sourcePackage);
            var sourceLayout = VariaLayoutSerializer.GetSidecarContainedPath(root, sourcePackage);
            var layout = File.ReadAllText(sourceLayout);
            var duplicate = new SsisStudioDuplicatePackageArgs(project.SolutionSessionId, root, project.ProjectPath,
                project.ProjectGuid, source.RelativePath);
            var copied = await Send<SsisStudioPackageMutationResult>("ssisStudio.duplicatePackage", duplicate);
            var copiedPackage = Path.Combine(dir, copied.RelativePath);
            var copy = DtsxSerializer.LoadFile(root, copiedPackage);
            var entries = ExternalizedScriptStore.InspectPackageScripts(root, copiedPackage, copy);
            var copiedTask = entries.Single(e => e.Kind == SsisScriptKind.ScriptTask);
            var local = entries.Single(e => e.Kind == SsisScriptKind.ScriptComponent && !e.IsLinked);
            var linked = entries.Single(e => e.IsLinked);
            var open = ExternalizedScriptStore.EnsureExternalized(root, copiedPackage, copy, copiedTask.TargetId);
            var folder = Path.Combine(root, open.SourcePath);
            var copiedFile = Path.Combine(folder, "ScriptMain.cs");
            var more = File.ReadAllText(Path.Combine(folder, "src", "More.cs"));
            check(copiedTask.SourcePath == open.SourcePath && copiedTask.SourcePath != task.SourcePath
                && copiedTask.VstaProjectName != task.VstaProjectName && copiedTask.Manifest?.VstaProjectName == copiedTask.VstaProjectName
                && copiedTask.Binding?.ProjectName == copiedTask.VstaProjectName && !copiedTask.HasBinary
                && File.ReadAllText(copiedFile).Contains("// External edit", StringComparison.Ordinal)
                && more.Contains($"namespace {copiedTask.VstaProjectName};", StringComparison.Ordinal)
                && more.Contains($"using Alias = {copiedTask.VstaProjectName}.More;", StringComparison.Ordinal)
                && more.Contains($"global::{copiedTask.VstaProjectName}.More Self", StringComparison.Ordinal)
                && more.Contains(literals, StringComparison.Ordinal)
                && File.ReadAllText(Path.Combine(folder, "DtsVariables.g.cs")).Contains(copiedTask.VstaProjectName, StringComparison.Ordinal)
                && Directory.GetFiles(preexisting).Length == 1,
                "UI-708: Edit Script opens the duplicate's own folder, namespace and wrappers without reusing an existing folder");
            check(local.Externalized && local.Manifest?.VstaProjectName == local.VstaProjectName && !local.HasBinary
                && local.VstaProjectName != "SC_11111111222233334444555566667777"
                && File.Exists(Path.Combine(root, local.SourcePath, "BufferWrapper.g.cs"))
                && linked.SourcePath == shared.SourcePath && linked.VstaProjectName != shared.VstaProjectName && !linked.HasBinary,
                "UI-708: inline component gets a local copy while an intentional library link keeps only its shared sources");
            File.AppendAllText(copiedFile, "// Edit copy only");
            check(File.ReadAllText(sourceFile) == sourceText && File.ReadAllText(sourcePackage) == sourceXml
                && File.ReadAllText(sourceLayout) == layout, "UI-708: editing the copy leaves the original package, script and sidecar unchanged");

            var manifest = Path.Combine(root, shared.SourcePath, SsisScriptManifest.FileName);
            File.Delete(manifest);
            try
            {
                await Send<SsisStudioPackageMutationResult>("ssisStudio.duplicatePackage", duplicate with { NewName = "Incomplete" });
                check(false, "UI-708: missing script manifest must prevent duplication");
            }
            catch (RequestException ex) when (ex.Code == SsisErrorCodes.ScriptFormatError)
            {
                var incomplete = Path.Combine(root, "scripts", "Incomplete");
                check(!File.Exists(Path.Combine(dir, "Incomplete.dtsx"))
                    && (!Directory.Exists(incomplete) || !Directory.EnumerateFileSystemEntries(incomplete).Any())
                    && File.ReadAllText(sourceFile) == sourceText, "UI-708: failed duplication rolls back created scripts and package");
            }
        }
        finally { SafeDeleteDirectory(temp); }
    }

    private static async Task CheckScriptProjectHandlersEndToEndAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempRoot = CreateTempDir("varia-ssis-rpc-");
        try
        {
            var solRoot = Path.Combine(tempRoot, "sol");
            var stagingRoot = Path.Combine(tempRoot, "stage");
            Directory.CreateDirectory(solRoot);
            Directory.CreateDirectory(stagingRoot);

            var pkgRel = "ScriptGoldenSample.dtsx";
            File.Copy(LocateGoldenFixture(), Path.Combine(solRoot, pkgRel));

            using var dispatcher = new SsisStudioDispatcher();

            // 1. ssisStudio.scripts.inspect
            var inspectRes = (SsisStudioScriptsInspectResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.inspect",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsInspectArgs(solRoot, pkgRel), json),
                json,
                CancellationToken.None);

            check(inspectRes.PackageName == "ScriptGoldenSample"
                && inspectRes.Scripts.Count == 3
                && inspectRes.Scripts.Any(s => s.Kind == "scriptTask" && s.VstaProjectName == "ST_a1b2c3d4e5f60718293a4b5c6d7e8f90")
                && inspectRes.Scripts.Any(s => s.Kind == "scriptComponent" && s.VstaProjectName == "SC_0123456789abcdef0123456789abcdef"),
                "ssisStudio.scripts.inspect returns Script Tasks and Script Components through SsisStudioDispatcher");

            // 2. ssisStudio.scripts.extract
            var extractRes = (SsisStudioScriptsExtractResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.extract",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsExtractArgs(
                    solRoot,
                    pkgRel,
                    "{20000001-0000-0000-0000-000000000001}",
                    TargetServerVersion: "SQLServer2022",
                    SourcePath: "shared-scripts/FormatPayload",
                    StripSourceBinaries: true,
                    WriteUpdatedPackage: true), json),
                json,
                CancellationToken.None);

            check(extractRes.SourcePath == "shared-scripts/FormatPayload"
                && extractRes.StrippedSourceBinary
                && extractRes.WrittenFiles.Contains("ScriptMain.cs")
                && extractRes.WrittenFiles.Contains("varia.script.json")
                && !extractRes.WrittenFiles.Contains("DtsVariables.g.cs"),
                "ssisStudio.scripts.extract extracts to custom shared-scripts sourcePath without package-specific *.g.cs and strips binary from Clean Git source .dtsx");

            // 3. ssisStudio.scripts.stageTierA
            var stageRes = (SsisStudioScriptsStageTierAResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.stageTierA",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsStageTierAArgs(
                    solRoot,
                    stagingRoot,
                    "shared-scripts/FormatPayload",
                    TargetServerVersion: "SQLServer2022",
                    PackagePath: pkgRel,
                    TargetId: "{20000001-0000-0000-0000-000000000001}"), json),
                json,
                CancellationToken.None);

            check(File.Exists(stageRes.ProjectFilePath)
                && File.Exists(stageRes.NuGetConfigPath)
                && stageRes.VstaProjectName == "ST_a1b2c3d4e5f60718293a4b5c6d7e8f90",
                "ssisStudio.scripts.stageTierA stages ephemeral Tier A .csproj and NuGet.config without spawning dotnet");

            // 4. Simulate Main ScriptBuildRunner output + call ssisStudio.scripts.finalizeTierA
            Directory.CreateDirectory(stageRes.OutputDir);
            File.WriteAllBytes(
                Path.Combine(stageRes.OutputDir, stageRes.VstaProjectName + ".dll"),
                CreateSyntheticManagedPe(stageRes.VstaProjectName, new Version(1, 0, 0, 0), isILOnly: true, embeddedResourceNames: ["Varia.EmbeddedDeps.DemoDep.dll"]));
            File.WriteAllBytes(Path.Combine(stageRes.OutputDir, "e_sqlite3.dll"), [0x4D, 0x5A, 0x00, 0x00]);

            var finalizeArgs = new SsisStudioScriptsFinalizeTierAArgs(
                solRoot, stagingRoot, stageRes.OutputDir, "shared-scripts/FormatPayload", stageRes.VstaProjectName,
                PackagePath: pkgRel, OutputPackagePath: "bin/ScriptGoldenSample.dtsx", TargetId: "{20000001-0000-0000-0000-000000000001}");
            var finalizeRes = (SsisStudioScriptsFinalizeTierAResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.finalizeTierA", JsonSerializer.SerializeToElement(finalizeArgs, json), json, CancellationToken.None);

            check(finalizeRes.Injected
                && finalizeRes.EmbeddedDependencies.SequenceEqual(["DemoDep.dll"])
                && finalizeRes.Warnings.Any(w => w.AssemblyName == "e_sqlite3")
                && File.Exists(Path.Combine(solRoot, "bin", "ScriptGoldenSample.dtsx")),
                "ssisStudio.scripts.finalizeTierA inspects output via PEReader, reports native DLL warning, and injects binary into bin/*.dtsx");

            // Keep the successful output for the Clean Git binary check below.
            const string previousOutputPath = "bin/ExistingOutput.dtsx";
            var existingOutput = Path.Combine(solRoot, previousOutputPath);
            var outputPackage = new DtsxPackage { ObjectName = "Previous", ProtectionLevel = SsisProtectionLevel.DontSaveSensitive };
            outputPackage.ConnectionManagers.Add(new ConnectionManagerDocument
            {
                ObjectName = "Previous source", CreationName = "OLEDB", DtsId = Guid.NewGuid().ToString("B"),
                ConnectionString = "Provider=MSOLEDBSQL;Pwd=fixture-old;"
            });
            var outputXml = DtsxSerializer.Write(outputPackage, DtsxSaveMode.CleanGit, stripSensitive: false);
            File.WriteAllText(existingOutput, outputXml);
            string? warning = null;
            try
            {
                await dispatcher.DispatchAsync("ssisStudio.scripts.finalizeTierA",
                    JsonSerializer.SerializeToElement(finalizeArgs with { OutputPackagePath = previousOutputPath }, json), json, CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "SSIS_PASSWORD_REMOVAL") { warning = ex.Message; }
            check(warning == $"{previousOutputPath} — Previous source" && File.ReadAllText(existingOutput) == outputXml,
                "Replacing a separate script output checks the destination for saved passwords before writing");

            // Regression #3: outputDir outside stagingRoot is refused with SSIS_PATH_VIOLATION!
            var outputEscaped = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.scripts.finalizeTierA",
                    JsonSerializer.SerializeToElement(new SsisStudioScriptsFinalizeTierAArgs(
                        solRoot,
                        stagingRoot,
                        solRoot,
                        "shared-scripts/FormatPayload",
                        stageRes.VstaProjectName), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException error) when (error.Code == SsisErrorCodes.PathViolation)
            {
                outputEscaped = true;
            }
            check(outputEscaped, "ssisStudio.scripts.finalizeTierA refuses outputDir outside stagingRoot with SSIS_PATH_VIOLATION");

            // Regression #3: writing back a locked password-encrypted package or UserKey package fails closed!
            var encryptedPkgPath = Path.Combine(solRoot, "EncryptedPkg.dtsx");
            var encXml = File.ReadAllText(LocateGoldenFixture(), Encoding.UTF8)
                .Replace("DTS:ProtectionLevel=\"0\"", "DTS:ProtectionLevel=\"2\"", StringComparison.Ordinal);
            File.WriteAllText(encryptedPkgPath, encXml, Encoding.UTF8);
            var encRefused = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.scripts.extract",
                    JsonSerializer.SerializeToElement(new SsisStudioScriptsExtractArgs(
                        solRoot,
                        "EncryptedPkg.dtsx",
                        "{20000001-0000-0000-0000-000000000001}",
                        StripSourceBinaries: true,
                        WriteUpdatedPackage: true), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException error) when (error.Code == SsisErrorCodes.InvalidPassword)
            {
                encRefused = true;
            }
            check(encRefused, "ssisStudio.scripts.extract fails closed with SSIS_INVALID_PASSWORD when rewriting a locked password-protected .dtsx package");

            var userKeyPkgPath = Path.Combine(solRoot, "UserKeyPkg.dtsx");
            var userKeyXml = File.ReadAllText(LocateGoldenFixture(), Encoding.UTF8)
                .Replace("DTS:ProtectionLevel=\"0\"", "DTS:ProtectionLevel=\"1\"", StringComparison.Ordinal);
            File.WriteAllText(userKeyPkgPath, userKeyXml, Encoding.UTF8);
            var userKeyRefused = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.scripts.extract",
                    JsonSerializer.SerializeToElement(new SsisStudioScriptsExtractArgs(
                        solRoot,
                        "UserKeyPkg.dtsx",
                        "{20000001-0000-0000-0000-000000000001}",
                        StripSourceBinaries: true,
                        WriteUpdatedPackage: true), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException error) when (error.Code == SsisErrorCodes.UnsupportedProtectionLevel)
            {
                userKeyRefused = true;
            }
            check(userKeyRefused, "ssisStudio.scripts.extract fails closed with SSIS_UNSUPPORTED_PROTECTION_LEVEL when rewriting a UserKey .dtsx package");

            // Source .dtsx remains binary-free while bin/*.dtsx holds the injected binary!
            var sourcePkgAfter = DtsxSerializer.LoadFile(solRoot, pkgRel);
            var binPkgAfter = DtsxSerializer.LoadFile(solRoot, "bin/ScriptGoldenSample.dtsx");
            check(ScriptTaskProjectCodec.Read(sourcePkgAfter.Executables.First(e => e.ObjectName == "Format Payload")).BinaryItems.Count == 0
                && ScriptTaskProjectCodec.Read(binPkgAfter.Executables.First(e => e.ObjectName == "Format Payload")).BinaryItems.Count == 1,
                "Clean Git separation keeps source .dtsx binary-free while build output bin/*.dtsx carries compiled script binary");

            // 5. ssisStudio.scripts.discoverRefs
            var refsRes = (SsisStudioScriptsDiscoverRefsResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.discoverRefs",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsDiscoverRefsArgs(TargetServerVersion: "SQLServer2022"), json),
                json,
                CancellationToken.None);
            check(refsRes.TargetBand == "16.0", "ssisStudio.scripts.discoverRefs reports target assembly band cleanly");

            // 6. Path traversal via RPC returns SSIS_PATH_VIOLATION RequestException.
            var rejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.scripts.inspect",
                    JsonSerializer.SerializeToElement(new SsisStudioScriptsInspectArgs(solRoot, "../outside.dtsx"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException error) when (error.Code == SsisErrorCodes.PathViolation)
            {
                rejected = true;
            }
            check(rejected, "ssisStudio.scripts.inspect refuses out-of-root packagePath with SSIS_PATH_VIOLATION");
        }
        finally
        {
            SafeDeleteDirectory(tempRoot);
        }
    }

    private static async Task CheckScriptLifecycleAndHandlersAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempRoot = CreateTempDir("varia-ssis-lifecycle-");
        try
        {
            var solRoot = Path.Combine(tempRoot, "Sol");
            var projDir = Path.Combine(solRoot, "SalesProj");
            Directory.CreateDirectory(projDir);

            // 1. TryRead resilience on uninitialized ScriptTask & ScriptComponent (never throws ScriptFormatError).
            var emptyTask = new DtsxExecutable
            {
                ObjectName = "Uninitialized Task",
                DtsId = "{11111111-1111-1111-1111-111111111111}",
                RefId = @"Package\Uninitialized Task",
                CreationName = "Microsoft.ScriptTask",
                ExecutableType = "Microsoft.ScriptTask",
            };
            var emptyComp = new DtsxPipelineComponent
            {
                Id = "10",
                RefId = @"Package\DFT\Uninitialized Comp",
                Name = "Uninitialized Comp",
                ComponentClassId = "Microsoft.ManagedComponentHost",
                Properties =
                {
                    new DtsxComponentProperty { Name = "UserComponentTypeName", Value = "Microsoft.ScriptComponentHost" },
                },
            };
            check(ScriptTaskProjectCodec.IsScriptTask(emptyTask) && !ScriptTaskProjectCodec.TryRead(emptyTask, out _),
                "ScriptTaskProjectCodec.TryRead returns false cleanly on uninitialized ScriptTask");
            check(ScriptComponentCodec.IsScriptComponent(emptyComp) && !ScriptComponentCodec.TryRead(emptyComp, out _),
                "ScriptComponentCodec.TryRead returns false cleanly on uninitialized ScriptComponent");

            // Package with uninitialized ScriptTask, uninitialized ScriptComponent, and two same-named tasks in different containers.
            var pkg = new DtsxPackage
            {
                ObjectName = "SalesLoad",
                DtsId = "{AAAA1111-1111-1111-1111-111111111111}",
                PackageFormatVersion = 8,
            };
            pkg.Variables.Add(new DtsxVariable { ObjectName = "BatchId", Namespace = "User", DataType = 3, Value = "42" });
            pkg.Variables.Add(new DtsxVariable { ObjectName = "RowCount", Namespace = "User", DataType = 3, Value = "0" });
            pkg.Executables.Add(emptyTask);

            var dft = new DtsxExecutable
            {
                ObjectName = "DFT",
                DtsId = "{22222222-2222-2222-2222-222222222222}",
                RefId = @"Package\DFT",
                CreationName = "Microsoft.Pipeline",
                ExecutableType = "Microsoft.Pipeline",
                DataFlow = new DtsxDataFlowPipeline(),
            };
            dft.DataFlow.Components.Add(emptyComp);

            DtsxPipelineComponent MakeRoleComp(string id, string name, string role, bool asyncTransform = false)
            {
                var c = new DtsxPipelineComponent
                {
                    Id = id,
                    RefId = $@"Package\DFT\{name}",
                    Name = name,
                    ComponentClassId = "Microsoft.ManagedComponentHost",
                    Properties =
                    {
                        new DtsxComponentProperty { Name = "UserComponentTypeName", Value = "Microsoft.ScriptComponentHost" },
                    },
                };
                if (role == "Source")
                {
                    var o = new DtsxComponentOutput { Id = id + "_o", RefId = c.RefId + ".Outputs[Output 0]", Name = "Output 0" };
                    o.OutputColumns.Add(new DtsxPipelineColumn { Name = "OrderId", DataType = "i4", LineageId = id + "01" });
                    c.Outputs.Add(o);
                }
                else if (role == "Destination")
                {
                    var inp = new DtsxComponentInput { Id = id + "_i", RefId = c.RefId + ".Inputs[Input 0]", Name = "Input 0" };
                    inp.InputColumns.Add(new DtsxPipelineColumn { Name = "OrderId", DataType = "i4", LineageId = id + "01", UsageType = "readOnly" });
                    c.Inputs.Add(inp);
                }
                else
                {
                    var inp = new DtsxComponentInput { Id = id + "_i", RefId = c.RefId + ".Inputs[Input 0]", Name = "Input 0" };
                    inp.InputColumns.Add(new DtsxPipelineColumn { Name = "OrderId", DataType = "i4", LineageId = id + "01", UsageType = "readWrite" });
                    c.Inputs.Add(inp);
                    var o = new DtsxComponentOutput
                    {
                        Id = id + "_o",
                        RefId = c.RefId + ".Outputs[Output 0]",
                        Name = "Output 0",
                        SynchronousInputId = asyncTransform ? null : inp.Id,
                    };
                    o.OutputColumns.Add(new DtsxPipelineColumn { Name = "Normalized", DataType = "wstr", LineageId = id + "02" });
                    c.Outputs.Add(o);
                }
                return c;
            }

            dft.DataFlow.Components.Add(MakeRoleComp("20", "SourceCompA", "Source"));
            dft.DataFlow.Components.Add(MakeRoleComp("21", "SyncTransformA", "Transform", asyncTransform: false));
            dft.DataFlow.Components.Add(MakeRoleComp("22", "AsyncTransformA", "Transform", asyncTransform: true));
            dft.DataFlow.Components.Add(MakeRoleComp("23", "DestCompB", "Destination"));
            pkg.Executables.Add(dft);

            // Two same-named ScriptTasks in different Sequence Containers to verify collision-safe folder allocation.
            var seq1 = new DtsxExecutable
            {
                ObjectName = "Seq1",
                DtsId = "{33333333-3333-3333-3333-333333333331}",
                RefId = @"Package\Seq1",
                CreationName = "STOCK:SEQUENCE",
                ExecutableType = "STOCK:SEQUENCE",
            };
            var dupTask1 = new DtsxExecutable
            {
                ObjectName = "Compute Hash",
                DtsId = "{44444444-4444-4444-4444-444444444441}",
                RefId = @"Package\Seq1\Compute Hash",
                CreationName = "Microsoft.ScriptTask",
                ExecutableType = "Microsoft.ScriptTask",
            };
            seq1.Executables.Add(dupTask1);

            var seq2 = new DtsxExecutable
            {
                ObjectName = "Seq2",
                DtsId = "{33333333-3333-3333-3333-333333333332}",
                RefId = @"Package\Seq2",
                CreationName = "STOCK:SEQUENCE",
                ExecutableType = "STOCK:SEQUENCE",
            };
            var dupTask2 = new DtsxExecutable
            {
                ObjectName = "Compute Hash",
                DtsId = "{44444444-4444-4444-4444-444444444442}",
                RefId = @"Package\Seq2\Compute Hash",
                CreationName = "Microsoft.ScriptTask",
                ExecutableType = "Microsoft.ScriptTask",
            };
            seq2.Executables.Add(dupTask2);
            pkg.Executables.Add(seq1);
            pkg.Executables.Add(seq2);

            var pkgPath = Path.Combine(projDir, "SalesLoad.dtsx");
            File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), new UTF8Encoding(false));

            // InspectPackageScripts does not throw on uninitialized nodes!
            var inspectedList = ExternalizedScriptStore.InspectPackageScripts(solRoot, pkgPath, pkg);
            check(inspectedList.Count == 8
                && inspectedList.Any(e => e.TargetId == emptyTask.DtsId && !e.Initialized)
                && inspectedList.Any(e => e.TargetId == emptyComp.RefId && !e.Initialized),
                "ExternalizedScriptStore.InspectPackageScripts handles uninitialized ScriptTasks and ScriptComponents without throwing");

            // 2. EnsureExternalized collision-safe folder allocation & cross-container ownership isolation.
            var commonLibDir = Path.Combine(solRoot, "shared", "CommonLib");
            Directory.CreateDirectory(commonLibDir);

            var dup1Res = ExternalizedScriptStore.EnsureExternalized(solRoot, pkgPath, pkg, dupTask1.DtsId, tier: "tierA");

            // Regression (same-named unexternalized Task B in Seq2 must never see or mutate Task A's folder):
            var dup2BeforeInspect = ExternalizedScriptStore.InspectTarget(solRoot, pkgPath, pkg, dupTask2.DtsId);
            var listBeforeDup2 = ExternalizedScriptStore.InspectPackageScripts(solRoot, pkgPath, pkg);
            var dup2ListEntry = listBeforeDup2.First(e => e.TargetId == dupTask2.DtsId);
            check(!dup2BeforeInspect.Externalized
                && dup2BeforeInspect.SourcePath == "scripts/SalesLoad/Compute Hash_2"
                && !dup2ListEntry.Externalized
                && dup2ListEntry.Manifest is null,
                "InspectTarget and InspectPackageScripts never attribute Task A's folder to same-named unexternalized Task B");

            var dup1ManifestBefore = File.ReadAllText(Path.Combine(solRoot, dup1Res.SourcePath, SsisScriptManifest.FileName));
            var dup2CfgBefore = ExternalizedScriptStore.UpdateConfig(solRoot, pkgPath, pkg, dupTask2.DtsId, readOnlyVariables: ["User::BatchId"]);
            var dup1ManifestAfter = File.ReadAllText(Path.Combine(solRoot, dup1Res.SourcePath, SsisScriptManifest.FileName));
            check(!dup2CfgBefore.SyncedManifest && !dup2CfgBefore.SyncedWrappers && dup1ManifestBefore == dup1ManifestAfter,
                "UpdateConfig on unexternalized same-named Task B does not overwrite Task A's manifest or wrappers");
            check(ThrowsCoreCode(() => ExternalizedScriptStore.SyncWrappers(solRoot, pkgPath, pkg, dupTask2.DtsId), SsisErrorCodes.ScriptFormatError),
                "SyncWrappers on unexternalized same-named Task B refuses to target Task A's folder");
            check(ThrowsCoreCode(() => ExternalizedScriptStore.PromoteToSharedScript(solRoot, pkgPath, pkg, dupTask2.DtsId, "ShouldNotStealTaskA"), SsisErrorCodes.ScriptFormatError)
                && !Directory.Exists(Path.Combine(solRoot, "shared-scripts", "ShouldNotStealTaskA")),
                "PromoteToSharedScript on unexternalized same-named Task B refuses to promote Task A's folder");

            // Regression (initialSharedLibraries containment, existence, and scriptDir overlap):
            check(ThrowsCoreCode(() => ExternalizedScriptStore.EnsureExternalized(solRoot, pkgPath, pkg, dupTask2.DtsId, tier: "tierB",
                    initialSharedLibraries: [new ScriptSharedLibraryRef("shared/DoesNotExist")]), SsisErrorCodes.PathViolation),
                "EnsureExternalized rejects non-existent initialSharedLibraries path");
            check(ThrowsCoreCode(() => ExternalizedScriptStore.EnsureExternalized(solRoot, pkgPath, pkg, dupTask2.DtsId, tier: "tierB",
                    initialSharedLibraries: [new ScriptSharedLibraryRef("scripts")]), SsisErrorCodes.PathViolation),
                "EnsureExternalized rejects initialSharedLibraries path overlapping parent scripts directory");

            // Regression (NuGet ID/version dot-collapse rejection in SsisScriptManifestSerializer):
            foreach (var badId in new[] { ".", "..", ".Foo", "Foo.", "Foo..Bar" })
            {
                var badManifest = new SsisScriptManifest { Kind = "scriptTask", VstaProjectName = "ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
                badManifest.Packages.Add(new ScriptNuGetPackageRef(badId, "1.0.0"));
                check(ThrowsCoreCode(() => SsisScriptManifestSerializer.Validate(badManifest), SsisErrorCodes.ScriptFormatError),
                    $"SsisScriptManifestSerializer rejects invalid NuGet id '{badId}'");
            }
            foreach (var badVer in new[] { ".", "..", ".1.0", "1.0.", "1..0" })
            {
                var badManifest = new SsisScriptManifest { Kind = "scriptTask", VstaProjectName = "ST_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
                badManifest.Packages.Add(new ScriptNuGetPackageRef("Newtonsoft.Json", badVer));
                check(ThrowsCoreCode(() => SsisScriptManifestSerializer.Validate(badManifest), SsisErrorCodes.ScriptFormatError),
                    $"SsisScriptManifestSerializer rejects invalid NuGet version '{badVer}'");
            }

            var dup2Res = ExternalizedScriptStore.EnsureExternalized(solRoot, pkgPath, pkg, dupTask2.DtsId, tier: "tierB",
                initialPackages: [new ScriptNuGetPackageRef("Newtonsoft.Json", "13.0.3")],
                initialSharedLibraries: [new ScriptSharedLibraryRef("shared/CommonLib", "netstandard2.0")]);

            check(dup1Res.Created && !dup1Res.Extracted && dup1Res.SourcePath == "scripts/SalesLoad/Compute Hash"
                && dup1Res.WrittenFiles.Contains("ScriptMain.cs") && dup1Res.WrittenFiles.Contains("DtsVariables.g.cs"),
                "EnsureExternalized scaffolds Tier A starter + DtsVariables.g.cs for brand-new ScriptTask");
            check(dup2Res.Created && dup2Res.SourcePath == "scripts/SalesLoad/Compute Hash_2"
                && dup2Res.Tier == "tierB"
                && dup2Res.WrittenFiles.Contains("ScriptMain.cs")
                && !dup2Res.WrittenFiles.Contains("DtsVariables.g.cs"),
                "EnsureExternalized allocates collision-safe _2 folder and scaffolds Tier B without Tier A wrappers");

            // Idempotency check on second EnsureExternalized call.
            var dup2Again = ExternalizedScriptStore.EnsureExternalized(solRoot, pkgPath, pkg, dupTask2.DtsId);
            check(!dup2Again.Created && !dup2Again.Extracted && dup2Again.SourcePath == dup2Res.SourcePath && dup2Again.Tier == "tierB",
                "EnsureExternalized is idempotent on already-externalized script folder");

            // 3. ScriptComponent Source / Transform / Destination scaffolding (Tier A & Tier B).
            var srcRes = ExternalizedScriptStore.EnsureExternalized(solRoot, pkgPath, pkg, @"Package\DFT\SourceCompA", tier: "tierA");
            var syncRes = ExternalizedScriptStore.EnsureExternalized(solRoot, pkgPath, pkg, @"Package\DFT\SyncTransformA", tier: "tierA");
            var asyncRes = ExternalizedScriptStore.EnsureExternalized(solRoot, pkgPath, pkg, @"Package\DFT\AsyncTransformA", tier: "tierA");
            var destRes = ExternalizedScriptStore.EnsureExternalized(solRoot, pkgPath, pkg, @"Package\DFT\DestCompB", tier: "tierB");

            var srcMain = File.ReadAllText(Path.Combine(solRoot, srcRes.SourcePath, "main.cs"));
            var syncMain = File.ReadAllText(Path.Combine(solRoot, syncRes.SourcePath, "main.cs"));
            var asyncMain = File.ReadAllText(Path.Combine(solRoot, asyncRes.SourcePath, "main.cs"));
            var destMain = File.ReadAllText(Path.Combine(solRoot, destRes.SourcePath, "main.cs"));

            check(srcRes.Created && srcRes.WrittenFiles.Contains("BufferWrapper.g.cs") && srcRes.WrittenFiles.Contains("ComponentWrapper.g.cs")
                && srcMain.Contains("CreateNewOutputRows()", StringComparison.Ordinal),
                "EnsureExternalized scaffolds Tier A ScriptComponent Source with wrappers");
            check(syncRes.Created && syncMain.Contains("Input0_ProcessInputRow(Input0Buffer Row)", StringComparison.Ordinal),
                "EnsureExternalized scaffolds Tier A ScriptComponent Sync Transform matching WrapperGenerator identifiers");
            check(asyncRes.Created && asyncMain.Contains("Output0Buffer.AddRow()", StringComparison.Ordinal),
                "EnsureExternalized scaffolds Tier A ScriptComponent Async Transform referencing async output buffer");
            check(destRes.Created && destRes.Tier == "tierB"
                && destMain.Contains("VariaDestinationComponent<SsisRow>", StringComparison.Ordinal)
                && !destRes.WrittenFiles.Contains("BufferWrapper.g.cs"),
                "EnsureExternalized scaffolds Tier B ScriptComponent Destination without Tier A wrappers");

            // 4. End-to-end Dispatcher RPC checks for all 6 new methods.
            File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), new UTF8Encoding(false));
            using var dispatcher = new SsisStudioDispatcher();

            var inspectUninitialized = (SsisStudioScriptsInspectTargetResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.inspectTarget",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsInspectTargetArgs(solRoot, pkgPath, emptyTask.DtsId), json),
                json,
                CancellationToken.None);
            check(!inspectUninitialized.Initialized && !inspectUninitialized.Externalized && inspectUninitialized.Kind == "scriptTask",
                "ssisStudio.scripts.inspectTarget reports uninitialized ScriptTask cleanly");

            var ensureRpc = (SsisStudioScriptsEnsureExternalizedResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.ensureExternalized",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsEnsureExternalizedArgs(
                    RootPath: solRoot,
                    PackagePath: pkgPath,
                    TargetId: emptyTask.DtsId,
                    Tier: "tierA",
                    InitialPackages: [new SsisStudioScriptPackageRefDto("CsvHelper", "33.0.1")]), json),
                json,
                CancellationToken.None);
            check(ensureRpc.Created && ensureRpc.VstaProjectName.StartsWith("ST_", StringComparison.Ordinal) && ensureRpc.Kind == "scriptTask",
                "ssisStudio.scripts.ensureExternalized initializes and scaffolds uninitialized ScriptTask and persists package");

            var inspectAfter = (SsisStudioScriptsInspectTargetResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.inspectTarget",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsInspectTargetArgs(solRoot, pkgPath, emptyTask.DtsId), json),
                json,
                CancellationToken.None);
            check(inspectAfter.Initialized && inspectAfter.Externalized
                && inspectAfter.Packages.Count == 1 && inspectAfter.Packages[0].Id == "CsvHelper",
                "ssisStudio.scripts.inspectTarget returns persisted packages and initialized state after ensureExternalized");

            var updateCfgRpc = (SsisStudioScriptsUpdateConfigResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.updateConfig",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsUpdateConfigArgs(
                    RootPath: solRoot,
                    PackagePath: pkgPath,
                    TargetId: emptyTask.DtsId,
                    EntryPoint: "RunTask",
                    ReadOnlyVariables: ["User::BatchId"],
                    ReadWriteVariables: ["User::RowCount"]), json),
                json,
                CancellationToken.None);
            var generatedVarsAfterCfg = File.ReadAllText(Path.Combine(solRoot, ensureRpc.SourcePath, "DtsVariables.g.cs"));
            check(updateCfgRpc.EntryPoint == "RunTask"
                && updateCfgRpc.SyncedManifest
                && updateCfgRpc.SyncedWrappers
                && generatedVarsAfterCfg.Contains("public int BatchId", StringComparison.Ordinal)
                && generatedVarsAfterCfg.Contains("public int RowCount", StringComparison.Ordinal),
                "ssisStudio.scripts.updateConfig persists variables/entryPoint and syncs manifest + DtsVariables.g.cs");

            var syncRpc = (SsisStudioScriptsSyncWrappersResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.syncWrappers",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsSyncWrappersArgs(solRoot, pkgPath, emptyTask.DtsId), json),
                json,
                CancellationToken.None);
            check(syncRpc.WrittenFiles.Contains("DtsVariables.g.cs"),
                "ssisStudio.scripts.syncWrappers regenerates DtsVariables.g.cs for local Tier A script");

            var promoteRpc = (SsisStudioScriptsPromoteToSharedResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.promoteToShared",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsPromoteToSharedArgs(
                    RootPath: solRoot,
                    PackagePath: pkgPath,
                    TargetId: emptyTask.DtsId,
                    SharedName: "SharedCsvTask",
                    RemoveLocalFolder: true), json),
                json,
                CancellationToken.None);
            var sharedManifestText = File.ReadAllText(Path.Combine(solRoot, promoteRpc.NewSourcePath, SsisScriptManifest.FileName));
            check(promoteRpc.NewSourcePath == "shared-scripts/SharedCsvTask"
                && promoteRpc.RemovedLocalFolder
                && !Directory.Exists(Path.Combine(solRoot, promoteRpc.PreviousSourcePath))
                && !promoteRpc.CopiedFiles.Any(f => f.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase))
                && sharedManifestText.Contains("\"isShared\": true", StringComparison.Ordinal)
                && sharedManifestText.Contains("CsvHelper", StringComparison.Ordinal)
                && !sharedManifestText.Contains("vstaProjectName", StringComparison.OrdinalIgnoreCase),
                "ssisStudio.scripts.promoteToShared promotes portable .cs + manifest, omits *.g.cs/vstaProjectName, and cleans local folder after binding");

            // Promote duplicate name must fail closed with ALREADY_EXISTS.
            var duplicateRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.scripts.promoteToShared",
                    JsonSerializer.SerializeToElement(new SsisStudioScriptsPromoteToSharedArgs(
                        RootPath: solRoot,
                        PackagePath: pkgPath,
                        TargetId: dupTask1.DtsId,
                        SharedName: "SharedCsvTask"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "ALREADY_EXISTS")
            {
                duplicateRejected = true;
            }
            check(duplicateRejected, "ssisStudio.scripts.promoteToShared fails closed with ALREADY_EXISTS when shared folder exists");

            // Link another ScriptTask to the promoted shared script via RPC.
            var linkRpc = (SsisStudioScriptsLinkSharedResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.linkShared",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsLinkSharedArgs(
                    RootPath: solRoot,
                    PackagePath: pkgPath,
                    TargetId: dupTask1.DtsId,
                    SharedSourcePath: "shared-scripts/SharedCsvTask"), json),
                json,
                CancellationToken.None);
            check(linkRpc.IsLinked && linkRpc.SourcePath == "shared-scripts/SharedCsvTask",
                "ssisStudio.scripts.linkShared links ScriptTask to shared-scripts folder");

            // SyncWrappers on linked script MUST NOT write *.g.cs into shared-scripts/.
            var syncSharedRpc = (SsisStudioScriptsSyncWrappersResult)await dispatcher.DispatchAsync(
                "ssisStudio.scripts.syncWrappers",
                JsonSerializer.SerializeToElement(new SsisStudioScriptsSyncWrappersArgs(solRoot, pkgPath, dupTask1.DtsId), json),
                json,
                CancellationToken.None);
            check(syncSharedRpc.WrittenFiles.Count == 0
                && !File.Exists(Path.Combine(solRoot, "shared-scripts", "SharedCsvTask", "DtsVariables.g.cs")),
                "ssisStudio.scripts.syncWrappers never writes *.g.cs into shared-scripts folder");

            // 5. Upgraded ScanExternalScripts discovers folder-based scripts across both projectDir/scripts/ and solutionRoot/scripts/<Pkg>/ (filtered, no *.g.cs).
            var dtproj = new SsisProject
            {
                Name = "SalesProj",
                ProjectGuid = Guid.NewGuid().ToString("D").ToUpperInvariant(),
                DeploymentModel = SsisDeploymentModel.Project,
                TargetServerVersion = SsisTargetServerVersion.SqlServer2022,
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
            };
            dtproj.Packages.Add(new SsisProjectPackageEntry { Name = "SalesLoad.dtsx", RelativePath = "SalesLoad.dtsx", EntryPoint = true });
            var dtprojPath = Path.Combine(projDir, "SalesProj.dtproj");
            File.WriteAllText(dtprojPath, SsisProjectSerializer.Write(dtproj), new UTF8Encoding(false));

            var otherScriptDir = Path.Combine(solRoot, "scripts", "OtherPkg", "OtherTask");
            Directory.CreateDirectory(otherScriptDir);
            File.WriteAllText(Path.Combine(otherScriptDir, SsisScriptManifest.FileName),
                SsisScriptManifestSerializer.Write(new SsisScriptManifest { Kind = "scriptTask", VstaProjectName = "ST_99999999999999999999999999999999" }),
                new UTF8Encoding(false));
            File.WriteAllText(Path.Combine(otherScriptDir, "ScriptMain.cs"), "class Other {}\n", new UTF8Encoding(false));

            var localOnlyDir = Path.Combine(projDir, "scripts", "SalesLoad", "LocalOnly");
            Directory.CreateDirectory(localOnlyDir);
            File.WriteAllText(Path.Combine(localOnlyDir, SsisScriptManifest.FileName),
                SsisScriptManifestSerializer.Write(new SsisScriptManifest { Kind = "scriptTask", VstaProjectName = "ST_88888888888888888888888888888888" }),
                new UTF8Encoding(false));
            File.WriteAllText(Path.Combine(localOnlyDir, "DtsVariables.g.cs"), "// gen\n", new UTF8Encoding(false));

            var summary = SsisProjectInspector.LoadProjectSummary("sess-1", solRoot, dtprojPath, "SalesProj/SalesProj.dtproj", password: null);
            check(summary.ExternalScripts.Any(s => s.RelativePath == "scripts/SalesLoad/Compute Hash")
                && summary.ExternalScripts.Any(s => s.RelativePath == "scripts/SalesLoad/LocalOnly")
                && !summary.ExternalScripts.Any(s => s.Name.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase))
                && !summary.ExternalScripts.Any(s => s.PackageName.Equals("OtherPkg", StringComparison.OrdinalIgnoreCase)),
                "ScanExternalScripts discovers folder-based scripts in projectDir and solutionRoot/scripts/<Pkg>, filters out other projects, and omits *.g.cs");

            // 6. Visual Basic ScriptTask regression: never emit C# *.g.cs wrappers and fail closed on PromoteToSharedScript.
            var vbTask = new DtsxExecutable
            {
                ObjectName = "LegacyVbTask",
                DtsId = "{55555555-5555-5555-5555-555555555555}",
                RefId = @"Package\LegacyVbTask",
                CreationName = "Microsoft.ScriptTask",
                ExecutableType = "Microsoft.ScriptTask",
            };
            var vbProj = new ScriptTaskProject
            {
                ProjectName = "ST_55555555555555555555555555555555",
                Language = "VisualBasic",
                EntryPoint = "Main",
            };
            vbProj.ProjectItems.Add(new SsisScriptSourceItem("ScriptMain.vb", "Public Class ScriptMain\nEnd Class\n"));
            ScriptTaskProjectCodec.Write(vbTask, vbProj, includeBinaries: false);
            pkg.Executables.Add(vbTask);

            var vbExt = ExternalizedScriptStore.EnsureExternalized(solRoot, pkgPath, pkg, vbTask.DtsId);
            var vbFolder = Path.Combine(solRoot, vbExt.SourcePath);
            var vbCfg = ExternalizedScriptStore.UpdateConfig(solRoot, pkgPath, pkg, vbTask.DtsId, readOnlyVariables: ["User::BatchId"]);
            var vbSync = ExternalizedScriptStore.SyncWrappers(solRoot, pkgPath, pkg, vbTask.DtsId);
            check(vbExt.Extracted
                && !File.Exists(Path.Combine(vbFolder, "DtsVariables.g.cs"))
                && !vbCfg.SyncedWrappers
                && vbSync.WrittenFiles.Count == 0
                && !File.Exists(Path.Combine(vbFolder, "DtsVariables.g.cs")),
                "VisualBasic ScriptTask never receives C# *.g.cs wrappers in EnsureExternalized, UpdateConfig, or SyncWrappers");
            check(ThrowsCoreCode(() => ExternalizedScriptStore.PromoteToSharedScript(solRoot, pkgPath, pkg, vbTask.DtsId, "SharedVbBlocked"), SsisErrorCodes.ScriptFormatError)
                && !Directory.Exists(Path.Combine(solRoot, "shared-scripts", "SharedVbBlocked")),
                "PromoteToSharedScript fails closed with SSIS_SCRIPT_FORMAT_ERROR for VisualBasic scripts");

            // 7. Verify all 6 new script RPCs are registered in SqlService.MethodNames and routed to RequestLane.SsisStudio.
            using var sqlService = new SqlService();
            foreach (var rpcMethod in new[]
            {
                "ssisStudio.scripts.inspectTarget",
                "ssisStudio.scripts.ensureExternalized",
                "ssisStudio.scripts.updateConfig",
                "ssisStudio.scripts.syncWrappers",
                "ssisStudio.scripts.linkShared",
                "ssisStudio.scripts.promoteToShared",
            })
            {
                check(SqlService.MethodNames.Contains(rpcMethod, StringComparer.Ordinal)
                    && sqlService.LaneOf(rpcMethod) == Varia.Backend.Protocol.RequestLane.SsisStudio,
                    $"SqlService registers '{rpcMethod}' in MethodNames and routes it to RequestLane.SsisStudio");
            }
        }
        finally
        {
            SafeDeleteDirectory(tempRoot);
        }
    }

    private static byte[] CreateSyntheticManagedPe(
        string assemblyName,
        Version version,
        bool isILOnly,
        IReadOnlyList<string>? embeddedResourceNames = null)
    {
        var metadata = new MetadataBuilder();
        metadata.AddModule(
            0,
            metadata.GetOrAddString(assemblyName + ".dll"),
            metadata.GetOrAddGuid(Guid.NewGuid()),
            default,
            default);
        metadata.AddAssembly(
            metadata.GetOrAddString(assemblyName),
            version,
            default,
            default,
            default,
            AssemblyHashAlgorithm.Sha1);

        var resourceBlobs = new BlobBuilder();
        if (embeddedResourceNames is not null)
        {
            foreach (var resName in embeddedResourceNames)
            {
                var offset = (uint)resourceBlobs.Count;
                resourceBlobs.WriteInt32(4);
                resourceBlobs.WriteBytes(new byte[] { 1, 2, 3, 4 });
                metadata.AddManifestResource(
                    ManifestResourceAttributes.Public,
                    metadata.GetOrAddString(resName),
                    implementation: default,
                    offset: offset);
            }
        }

        var flags = isILOnly ? CorFlags.ILOnly : (CorFlags)0;
        var peHeader = PEHeaderBuilder.CreateLibraryHeader();
        var peBuilder = new ManagedPEBuilder(
            peHeader,
            new MetadataRootBuilder(metadata),
            ilStream: new BlobBuilder(),
            managedResources: resourceBlobs,
            flags: flags);

        var output = new BlobBuilder();
        peBuilder.Serialize(output);
        return output.ToArray();
    }

    private static bool ThrowsCoreCode(Action action, string expectedCode)
    {
        try
        {
            action();
            return false;
        }
        catch (SsisCoreException error)
        {
            return error.Code == expectedCode;
        }
    }

    private static string CreateTempDir(string prefix)
    {
        var path = Path.Combine(Path.GetTempPath(), prefix + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(path);
        return path;
    }

    private static void SafeDeleteDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path))
            {
                Directory.Delete(path, recursive: true);
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}
