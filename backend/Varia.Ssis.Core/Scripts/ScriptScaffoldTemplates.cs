using System.Text;

namespace Varia.Ssis.Core.Scripts;

public enum ScriptComponentRole
{
    Source = 0,
    Transform = 1,
    Destination = 2,
}

/// <summary>
/// Generates clean, compiling starter C# source files for newly created Control Flow Script Tasks
/// and Data Flow Script Components across both Tier A (<c>net472</c> VSTA) and Tier B (modern <c>.NET</c> Proxy).
/// </summary>
public static class ScriptScaffoldTemplates
{
    public const string ScriptTaskMainFileName = "ScriptMain.cs";
    public const string ScriptComponentMainFileName = "main.cs";

    public static ScriptComponentRole InferComponentRole(DtsxPipelineComponent component)
    {
        ArgumentNullException.ThrowIfNull(component);
        if (component.Inputs.Count == 0)
        {
            return ScriptComponentRole.Source;
        }

        var hasDataOutput = component.Outputs.Any(o => !o.IsErrorOut);
        if (!hasDataOutput)
        {
            return ScriptComponentRole.Destination;
        }

        return ScriptComponentRole.Transform;
    }

    public static bool IsAsyncTransform(DtsxPipelineComponent component)
    {
        ArgumentNullException.ThrowIfNull(component);
        if (component.Inputs.Count == 0)
        {
            return false;
        }
        return component.Outputs.Any(o => !o.IsErrorOut && IsAsyncOutput(o));
    }

    public static bool TryParseRole(string? raw, out ScriptComponentRole role)
    {
        role = ScriptComponentRole.Transform;
        if (string.IsNullOrWhiteSpace(raw))
        {
            return false;
        }

        switch (raw.Trim().ToLowerInvariant())
        {
            case "source":
                role = ScriptComponentRole.Source;
                return true;
            case "transform":
            case "transformation":
                role = ScriptComponentRole.Transform;
                return true;
            case "destination":
                role = ScriptComponentRole.Destination;
                return true;
            default:
                return false;
        }
    }

    public static string FormatRole(ScriptComponentRole role) => role switch
    {
        ScriptComponentRole.Source => "Source",
        ScriptComponentRole.Destination => "Destination",
        _ => "Transform",
    };

    /// <summary>
    /// Generates starter C# source file(s) for a Control Flow Script Task.
    /// </summary>
    public static IReadOnlyList<SsisScriptSourceItem> GenerateScriptTaskStarter(
        string vstaProjectName,
        string tier = "tierA",
        string entryPoint = "Main",
        bool hasVariables = false)
    {
        var safeNs = WrapperGenerator.SanitizeNamespace(vstaProjectName);
        var safeEntry = WrapperGenerator.SanitizeIdentifier(
            string.IsNullOrWhiteSpace(entryPoint) ? "Main" : entryPoint,
            "Main");

        var isTierB = string.Equals(tier, "tierB", StringComparison.OrdinalIgnoreCase);
        var content = isTierB
            ? BuildTierBScriptTask(safeNs)
            : BuildTierAScriptTask(safeNs, safeEntry, hasVariables);

        return [new SsisScriptSourceItem(ScriptTaskMainFileName, content, "UTF8")];
    }

    /// <summary>
    /// Generates starter C# source file(s) for a Data Flow Script Component (<see cref="ScriptComponentRole.Source"/>,
    /// <see cref="ScriptComponentRole.Transform"/> sync/async, or <see cref="ScriptComponentRole.Destination"/>).
    /// </summary>
    public static IReadOnlyList<SsisScriptSourceItem> GenerateScriptComponentStarter(
        string vstaProjectName,
        DtsxPipelineComponent component,
        string tier = "tierA",
        ScriptComponentRole? explicitRole = null)
    {
        ArgumentNullException.ThrowIfNull(component);
        var safeNs = WrapperGenerator.SanitizeNamespace(vstaProjectName);
        var role = explicitRole ?? InferComponentRole(component);
        var isTierB = string.Equals(tier, "tierB", StringComparison.OrdinalIgnoreCase);

        string content;
        if (isTierB)
        {
            content = role switch
            {
                ScriptComponentRole.Source => BuildTierBSourceComponent(safeNs),
                ScriptComponentRole.Destination => BuildTierBDestinationComponent(safeNs),
                _ => BuildTierBTransformComponent(safeNs, IsAsyncTransform(component)),
            };
        }
        else
        {
            content = BuildTierAScriptComponent(safeNs, component, role);
        }

        return [new SsisScriptSourceItem(ScriptComponentMainFileName, content, "UTF8")];
    }

    private static string BuildTierAScriptTask(string safeNs, string safeEntryPoint, bool hasVariables)
    {
        var sb = new StringBuilder(512);
        sb.Append("using System;\n");
        sb.Append("using Microsoft.SqlServer.Dts.Runtime;\n");
        sb.Append("using Microsoft.SqlServer.Dts.Tasks.ScriptTask;\n\n");
        sb.Append("namespace ").Append(safeNs).Append('\n');
        sb.Append("{\n");
        sb.Append("    [SSISScriptTaskEntryPointAttribute]\n");
        sb.Append("    public partial class ScriptMain : VSTARTScriptObjectModelBase\n");
        sb.Append("    {\n");
        sb.Append("        public void ").Append(safeEntryPoint).Append("()\n");
        sb.Append("        {\n");
        if (hasVariables)
        {
            sb.Append("            var vars = new DtsVariables(Dts.Variables);\n");
            sb.Append("            _ = vars;\n\n");
        }
        sb.Append("            // Add your Script Task implementation here.\n");
        sb.Append("            Dts.TaskResult = (int)DTSExecResult.Success;\n");
        sb.Append("        }\n");
        sb.Append("    }\n");
        sb.Append("}\n");
        return sb.ToString();
    }

    private static string BuildTierBScriptTask(string safeNs)
    {
        var sb = new StringBuilder(512);
        sb.Append("using System;\n");
        sb.Append("using Varia.Ssis.ScriptSdk;\n\n");
        sb.Append("namespace ").Append(safeNs).Append('\n');
        sb.Append("{\n");
        sb.Append("    public sealed class ScriptMain : VariaScriptTask\n");
        sb.Append("    {\n");
        sb.Append("        public override ScriptTaskResult Execute(SsisTaskContext context)\n");
        sb.Append("        {\n");
        sb.Append("            // Access bound variables via context.Variables and emit log events via context.Events.\n");
        sb.Append("            // Override ExecuteAsync(SsisTaskContext context) to use async/await directly.\n");
        sb.Append("            return ScriptTaskResult.Success;\n");
        sb.Append("        }\n");
        sb.Append("    }\n");
        sb.Append("}\n");
        return sb.ToString();
    }

    private static string BuildTierAScriptComponent(string safeNs, DtsxPipelineComponent component, ScriptComponentRole role)
    {
        var sb = new StringBuilder(1024);
        sb.Append("using System;\n");
        sb.Append("using Microsoft.SqlServer.Dts.Pipeline;\n");
        sb.Append("using Microsoft.SqlServer.Dts.Pipeline.Wrapper;\n");
        sb.Append("using Microsoft.SqlServer.Dts.Runtime.Wrapper;\n\n");
        sb.Append("namespace ").Append(safeNs).Append('\n');
        sb.Append("{\n");
        sb.Append("    [SSISScriptComponentEntryPointAttribute]\n");
        sb.Append("    public class ScriptMain : UserComponent\n");
        sb.Append("    {\n");
        sb.Append("        public override void PreExecute()\n");
        sb.Append("        {\n");
        sb.Append("            base.PreExecute();\n");
        sb.Append("        }\n\n");
        sb.Append("        public override void PostExecute()\n");
        sb.Append("        {\n");
        sb.Append("            base.PostExecute();\n");
        sb.Append("        }\n");

        var hasInputs = component.Inputs.Count > 0;
        var firstAsyncOutput = component.Outputs.FirstOrDefault(o => !o.IsErrorOut && IsAsyncOutput(o));
        var asyncOutBufferName = firstAsyncOutput is not null
            ? WrapperGenerator.SanitizeIdentifier(firstAsyncOutput.Name, "Output0") + "Buffer"
            : "Output0Buffer";

        if (role == ScriptComponentRole.Source && !hasInputs && firstAsyncOutput is not null)
        {
            sb.Append('\n');
            sb.Append("        public override void CreateNewOutputRows()\n");
            sb.Append("        {\n");
            sb.Append("            // Emit rows using:\n");
            sb.Append("            // ").Append(asyncOutBufferName).Append(".AddRow();\n");
            sb.Append("            // ").Append(asyncOutBufferName).Append(".ColumnName = value;\n");
            sb.Append("        }\n");
        }
        else if (hasInputs)
        {
            var primaryInput = component.Inputs[0];
            var inputPrefix = WrapperGenerator.SanitizeIdentifier(primaryInput.Name, "Input0");
            var bufferClass = inputPrefix + "Buffer";

            sb.Append('\n');
            sb.Append("        public override void ").Append(inputPrefix).Append("_ProcessInputRow(").Append(bufferClass).Append(" Row)\n");
            sb.Append("        {\n");
            if (role == ScriptComponentRole.Destination)
            {
                sb.Append("            // Consume input row values and write to your target destination.\n");
            }
            else if (firstAsyncOutput is not null)
            {
                sb.Append("            // Emit asynchronous output rows using:\n");
                sb.Append("            // ").Append(asyncOutBufferName).Append(".AddRow();\n");
                sb.Append("            // Override ").Append(inputPrefix).Append("_ProcessInput(").Append(bufferClass).Append(" Buffer) to call ")
                    .Append(asyncOutBufferName).Append(".SetEndOfRowset() when Buffer.EndOfRowset() is true.\n");
            }
            else
            {
                sb.Append("            // Transform input/output columns on Row in place.\n");
            }
            sb.Append("        }\n");
        }

        sb.Append("    }\n");
        sb.Append("}\n");
        return sb.ToString();
    }

    private static string BuildTierBSourceComponent(string safeNs)
    {
        var sb = new StringBuilder(512);
        sb.Append("using System;\n");
        sb.Append("using Varia.Ssis.ScriptSdk;\n\n");
        sb.Append("namespace ").Append(safeNs).Append('\n');
        sb.Append("{\n");
        sb.Append("    public sealed class ScriptMain : VariaSourceComponent<SsisRow>\n");
        sb.Append("    {\n");
        sb.Append("        public override void PreExecute(SsisComponentContext context)\n");
        sb.Append("        {\n");
        sb.Append("        }\n\n");
        sb.Append("        public override void CreateNewOutputRows(VariaOutputBuffer<SsisRow> outputBuffer, SsisComponentContext context)\n");
        sb.Append("        {\n");
        sb.Append("            // Emit rows using:\n");
        sb.Append("            // var row = outputBuffer.AddRow();\n");
        sb.Append("            // row[\"ColumnName\"] = value;\n");
        sb.Append("            outputBuffer.SetEndOfRowset();\n");
        sb.Append("        }\n\n");
        sb.Append("        public override void PostExecute(SsisComponentContext context)\n");
        sb.Append("        {\n");
        sb.Append("        }\n");
        sb.Append("    }\n");
        sb.Append("}\n");
        return sb.ToString();
    }

    private static string BuildTierBTransformComponent(string safeNs, bool isAsync)
    {
        var sb = new StringBuilder(512);
        sb.Append("using System;\n");
        sb.Append("using Varia.Ssis.ScriptSdk;\n\n");
        sb.Append("namespace ").Append(safeNs).Append('\n');
        sb.Append("{\n");
        sb.Append("    public sealed class ScriptMain : VariaTransformComponent<SsisRow>\n");
        sb.Append("    {\n");
        sb.Append("        public override void PreExecute(SsisComponentContext context)\n");
        sb.Append("        {\n");
        sb.Append("        }\n\n");
        sb.Append("        public override void ProcessInputRow(SsisRow row, VariaOutputBuffer<SsisRow>? outputBuffer)\n");
        sb.Append("        {\n");
        if (isAsync)
        {
            sb.Append("            // Asynchronous transform: emit output rows using outputBuffer?.AddRow().\n");
        }
        else
        {
            sb.Append("            // Synchronous transform: mutate row[\"ColumnName\"] in place.\n");
        }
        sb.Append("        }\n\n");
        sb.Append("        public override void PostExecute(SsisComponentContext context)\n");
        sb.Append("        {\n");
        sb.Append("        }\n");
        sb.Append("    }\n");
        sb.Append("}\n");
        return sb.ToString();
    }

    private static string BuildTierBDestinationComponent(string safeNs)
    {
        var sb = new StringBuilder(512);
        sb.Append("using System;\n");
        sb.Append("using Varia.Ssis.ScriptSdk;\n\n");
        sb.Append("namespace ").Append(safeNs).Append('\n');
        sb.Append("{\n");
        sb.Append("    public sealed class ScriptMain : VariaDestinationComponent<SsisRow>\n");
        sb.Append("    {\n");
        sb.Append("        public override void PreExecute(SsisComponentContext context)\n");
        sb.Append("        {\n");
        sb.Append("        }\n\n");
        sb.Append("        public override void ProcessInputRow(SsisRow row, SsisComponentContext context)\n");
        sb.Append("        {\n");
        sb.Append("            // Consume input row values and write to your target destination.\n");
        sb.Append("        }\n\n");
        sb.Append("        public override void PostExecute(SsisComponentContext context)\n");
        sb.Append("        {\n");
        sb.Append("        }\n");
        sb.Append("    }\n");
        sb.Append("}\n");
        return sb.ToString();
    }

    private static bool IsAsyncOutput(DtsxComponentOutput output) =>
        string.IsNullOrWhiteSpace(output.SynchronousInputId)
        || output.SynchronousInputId == "0";
}
