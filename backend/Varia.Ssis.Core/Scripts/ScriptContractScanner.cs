using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Varia.Ssis.Core.Scripts;

public enum ScriptContractEntryKind
{
    None = 0,
    AttributeScriptTask = 1,
    AttributeScriptComponent = 2,
    TierBTask = 3,
    TierBTransform = 4,
    TierBSource = 5,
    TierBDestination = 6,
}

public sealed record ScriptContractMemberInfo(
    string SlotName,
    string PropertyName,
    string ClrType,
    bool Required,
    bool ReadWrite,
    string Direction,
    string? Description = null,
    string? SourceFile = null,
    int Line = 0);

public sealed record ScriptContractDiagnostic(
    string Code,
    string Severity,
    string SlotName,
    string Message,
    string? SourceFile = null,
    int Line = 0);

public sealed record ScannedScriptContract(
    SsisScriptContract Contract,
    string? DeclaringNamespace,
    string? DeclaringClassName,
    ScriptContractEntryKind EntryKind,
    string? EntryMethodReturnType,
    bool DefinesContractAttributes,
    IReadOnlyList<ScriptContractMemberInfo> Members,
    IReadOnlyList<ScriptContractDiagnostic> Diagnostics)
{
    public bool HasDeclaredContract => !Contract.IsEmpty;
    public bool HasDeclaringType => !string.IsNullOrWhiteSpace(DeclaringClassName);
}

/// <summary>
/// Pure, Roslyn-free, ReDoS-safe static scanner for SSIS shared script binding contracts declared
/// via <c>varia.script.json</c> (<c>contract</c>) and/or C# attributes
/// (<c>[SsisInput]</c>, <c>[SsisOutput]</c>, <c>[InputColumn]</c>, <c>[OutputColumn]</c>).
/// Keeps <c>Varia.Backend</c> strictly free of Roslyn while providing deterministic contract extraction,
/// binding validation, and memoization hashing.
/// </summary>
public static class ScriptContractScanner
{
    private static readonly TimeSpan RegexTimeout = TimeSpan.FromMilliseconds(250);

    private static readonly Regex NamespaceRegex = new(
        @"^\s*namespace\s+([A-Za-z_][A-Za-z0-9_.]*)\s*(?:;|\{)",
        RegexOptions.Multiline | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking,
        RegexTimeout);

    private static readonly Regex ClassDeclRegex = new(
        @"(?:public|internal)\s+(?:sealed\s+|partial\s+)*class\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([A-Za-z0-9_.,<>\s]+))?",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking,
        RegexTimeout);

    private static readonly Regex AttributeDeclRegex = new(
        @"class\s+(?:SsisInput|SsisOutput|InputColumn|OutputColumn)Attribute\b",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking,
        RegexTimeout);

    private static readonly Regex ContractAttributeRegex = new(
        @"\[(SsisInput|SsisOutput|InputColumn|OutputColumn)(?:Attribute)?(?:\(([^\]\r\n]{0,512})\))?\]",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking,
        RegexTimeout);

    private static readonly Regex PropertyAfterAttributeRegex = new(
        @"^\s*(?:\[[A-Za-z0-9_.,""=\s()]{0,256}\]\s*)*(?:(public|private|protected|internal)\s+)?(?:(static)\s+)?(?:(?:virtual|override|sealed|required|new)\s+)*([A-Za-z_][A-Za-z0-9_<>?\[\].,\s]{0,96}?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([^}\r\n]{0,256})\}",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking,
        RegexTimeout);

    private static readonly Regex ExecuteMethodRegex = new(
        @"\bpublic\s+(void|bool|int)\s+Execute\s*\(\s*\)",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking,
        RegexTimeout);

    private static readonly Regex ProcessRowMethodRegex = new(
        @"\bpublic\s+void\s+ProcessRow\s*\(\s*[A-Za-z0-9_.]*ContractRow\s+[A-Za-z_][A-Za-z0-9_]*\s*\)",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking,
        RegexTimeout);

    private static readonly Regex NamedArgStringRegex = new(
        @"\b(Name|Description|DefaultValue)\s*=\s*""([^""\\]{0,256})""",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking,
        RegexTimeout);

    private static readonly Regex NamedArgBoolRegex = new(
        @"\b(Required|ReadWrite)\s*=\s*(true|false)\b",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking,
        RegexTimeout);

    private static readonly Regex PositionalStringRegex = new(
        @"^\s*""([^""\\]{1,128})""",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking,
        RegexTimeout);

    /// <summary>
    /// Scans both <paramref name="manifest"/> and portable user <paramref name="sources"/> (skipping <c>*.g.cs</c>)
    /// to build a deterministic merged <see cref="ScannedScriptContract"/>.
    /// </summary>
    public static ScannedScriptContract Scan(
        SsisScriptManifest manifest,
        IReadOnlyList<SsisScriptSourceItem> sources)
    {
        ArgumentNullException.ThrowIfNull(manifest);
        ArgumentNullException.ThrowIfNull(sources);

        var members = new List<ScriptContractMemberInfo>();
        var diagnostics = new List<ScriptContractDiagnostic>();
        var definesAttrs = false;
        string? declaringNs = null;
        string? declaringClass = null;
        var entryKind = ScriptContractEntryKind.None;
        string? entryMethodReturn = null;

        var inputs = new List<ScriptContractSlot>();
        var outputs = new List<ScriptContractSlot>();
        var inputColumns = new List<ScriptContractColumnSlot>();
        var outputColumns = new List<ScriptContractColumnSlot>();

        var seenInputs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenOutputs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenInCols = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenOutCols = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        // 1. Scan portable C# sources deterministically (skipping generated *.g.cs files).
        foreach (var source in sources.OrderBy(s => s.RelativePath, StringComparer.Ordinal))
        {
            if (source.RelativePath.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            if (!source.RelativePath.EndsWith(".cs", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            var text = StripCommentsPreservingNewlines(source.Content);
            if (AttributeDeclRegex.IsMatch(text))
            {
                definesAttrs = true;
            }

            var nsMatch = NamespaceRegex.Match(text);
            var fileNs = nsMatch.Success ? nsMatch.Groups[1].Value.Trim() : null;

            // Locate primary candidate class & entry pattern in this file.
            foreach (Match classMatch in ClassDeclRegex.Matches(text))
            {
                var candidateClass = classMatch.Groups[1].Value.Trim();
                var baseClause = classMatch.Groups[2].Success ? classMatch.Groups[2].Value : string.Empty;
                if (candidateClass.EndsWith("Attribute", StringComparison.Ordinal)
                    || candidateClass.Equals("ContractRow", StringComparison.Ordinal)
                    || candidateClass.Equals("ScriptMain", StringComparison.Ordinal))
                {
                    continue;
                }

                var detected = DetectEntryKind(baseClause, text, manifest.Kind, out var retType);
                if (declaringClass is null || (entryKind == ScriptContractEntryKind.None && detected != ScriptContractEntryKind.None))
                {
                    declaringClass = candidateClass;
                    declaringNs = fileNs;
                    if (detected != ScriptContractEntryKind.None)
                    {
                        entryKind = detected;
                        entryMethodReturn = retType;
                    }
                }
            }

            // Scan attribute-annotated properties.
            foreach (Match attrMatch in ContractAttributeRegex.Matches(text))
            {
                if (members.Count >= SsisScriptLimits.MaxContractSlots)
                {
                    break;
                }

                var attrKind = attrMatch.Groups[1].Value;
                var attrArgs = attrMatch.Groups[2].Success ? attrMatch.Groups[2].Value : string.Empty;
                var lineNo = CountLinesUpTo(text, attrMatch.Index);

                var afterIdx = attrMatch.Index + attrMatch.Length;
                var tailLen = Math.Min(512, text.Length - afterIdx);
                var tail = tailLen > 0 ? text.Substring(afterIdx, tailLen) : string.Empty;
                var propMatch = PropertyAfterAttributeRegex.Match(tail);
                if (!propMatch.Success)
                {
                    diagnostics.Add(new ScriptContractDiagnostic(
                        "VARIA_CONTRACT_001",
                        "error",
                        attrKind,
                        $"[{attrKind}] must be applied to a public instance property.",
                        source.RelativePath,
                        lineNo));
                    continue;
                }

                var visibility = propMatch.Groups[1].Value;
                var isStatic = propMatch.Groups[2].Success && propMatch.Groups[2].Length > 0;
                var rawClrType = NormalizeTypeName(propMatch.Groups[3].Value);
                var propName = propMatch.Groups[4].Value.Trim();
                var accessors = propMatch.Groups[5].Value;

                var (slotNameOverride, description, defaultValue, required, readWrite) = ParseAttributeArgs(attrArgs);
                var slotName = string.IsNullOrWhiteSpace(slotNameOverride) ? propName : slotNameOverride;

                if (!string.Equals(visibility, "public", StringComparison.Ordinal) || isStatic)
                {
                    diagnostics.Add(new ScriptContractDiagnostic(
                        "VARIA_CONTRACT_001",
                        "error",
                        slotName,
                        $"Contract member '{propName}' decorated with [{attrKind}] must be a public non-static property.",
                        source.RelativePath,
                        lineNo));
                    continue;
                }

                var hasPublicGetter = accessors.Contains("get", StringComparison.Ordinal)
                    && !accessors.Contains("private get", StringComparison.Ordinal)
                    && !accessors.Contains("protected get", StringComparison.Ordinal)
                    && !accessors.Contains("internal get", StringComparison.Ordinal);
                var hasPublicSetter = (accessors.Contains("set", StringComparison.Ordinal) || accessors.Contains("init", StringComparison.Ordinal))
                    && !accessors.Contains("private set", StringComparison.Ordinal)
                    && !accessors.Contains("protected set", StringComparison.Ordinal)
                    && !accessors.Contains("internal set", StringComparison.Ordinal);

                if (attrKind is "SsisInput" or "InputColumn" && !hasPublicSetter)
                {
                    diagnostics.Add(new ScriptContractDiagnostic(
                        "VARIA_CONTRACT_002",
                        "error",
                        slotName,
                        $"[{attrKind}] property '{propName}' must declare a public setter so the generated adapter can inject bound values.",
                        source.RelativePath,
                        lineNo));
                }
                if (attrKind is "SsisOutput" or "OutputColumn" && !hasPublicGetter)
                {
                    diagnostics.Add(new ScriptContractDiagnostic(
                        "VARIA_CONTRACT_003",
                        "error",
                        slotName,
                        $"[{attrKind}] property '{propName}' must declare a public getter so the generated adapter can read output values.",
                        source.RelativePath,
                        lineNo));
                }

                var isColAttr = attrKind is "InputColumn" or "OutputColumn";
                if (isColAttr && manifest.Kind.Equals("scriptTask", StringComparison.OrdinalIgnoreCase))
                {
                    diagnostics.Add(new ScriptContractDiagnostic(
                        "VARIA_CONTRACT_006",
                        "warning",
                        slotName,
                        $"[{attrKind}] is intended for Data Flow Script Components, not Control Flow Script Tasks.",
                        source.RelativePath,
                        lineNo));
                }

                var direction = attrKind switch
                {
                    "SsisInput" => "input",
                    "SsisOutput" => "output",
                    "InputColumn" => "inputColumn",
                    _ => "outputColumn",
                };

                var added = attrKind switch
                {
                    "SsisInput" => seenInputs.Add(slotName),
                    "SsisOutput" => seenOutputs.Add(slotName),
                    "InputColumn" => seenInCols.Add(slotName),
                    _ => seenOutCols.Add(slotName),
                };

                if (!added)
                {
                    diagnostics.Add(new ScriptContractDiagnostic(
                        "VARIA_CONTRACT_004",
                        "error",
                        slotName,
                        $"Duplicate [{attrKind}] contract slot '{slotName}'.",
                        source.RelativePath,
                        lineNo));
                    continue;
                }

                members.Add(new ScriptContractMemberInfo(
                    slotName,
                    propName,
                    rawClrType,
                    required,
                    readWrite,
                    direction,
                    description,
                    source.RelativePath,
                    lineNo));

                switch (attrKind)
                {
                    case "SsisInput":
                        inputs.Add(new ScriptContractSlot(slotName, rawClrType, required, description, defaultValue));
                        break;
                    case "SsisOutput":
                        outputs.Add(new ScriptContractSlot(slotName, rawClrType, required, description, defaultValue));
                        break;
                    case "InputColumn":
                        inputColumns.Add(new ScriptContractColumnSlot(slotName, rawClrType, required, readWrite, description));
                        break;
                    case "OutputColumn":
                        outputColumns.Add(new ScriptContractColumnSlot(slotName, rawClrType, required, true, description));
                        break;
                }
            }
        }

        // 2. Merge manifest-declared contract slots (if any) without duplicating attribute-discovered slots.
        if (manifest.Contract is not null)
        {
            foreach (var slot in manifest.Contract.Inputs)
            {
                if (seenInputs.Add(slot.Name))
                {
                    inputs.Add(slot);
                    members.Add(new ScriptContractMemberInfo(slot.Name, WrapperGenerator.SanitizeIdentifier(slot.Name, "Input"), slot.ClrType, slot.Required, false, "input", slot.Description));
                }
            }
            foreach (var slot in manifest.Contract.Outputs)
            {
                if (seenOutputs.Add(slot.Name))
                {
                    outputs.Add(slot);
                    members.Add(new ScriptContractMemberInfo(slot.Name, WrapperGenerator.SanitizeIdentifier(slot.Name, "Output"), slot.ClrType, slot.Required, true, "output", slot.Description));
                }
            }
            foreach (var col in manifest.Contract.InputColumns)
            {
                if (seenInCols.Add(col.Name))
                {
                    inputColumns.Add(col);
                    members.Add(new ScriptContractMemberInfo(col.Name, WrapperGenerator.SanitizeIdentifier(col.Name, "InputCol"), col.ClrType, col.Required, col.ReadWrite, "inputColumn", col.Description));
                }
            }
            foreach (var col in manifest.Contract.OutputColumns)
            {
                if (seenOutCols.Add(col.Name))
                {
                    outputColumns.Add(col);
                    members.Add(new ScriptContractMemberInfo(col.Name, WrapperGenerator.SanitizeIdentifier(col.Name, "OutputCol"), col.ClrType, col.Required, true, "outputColumn", col.Description));
                }
            }
        }

        var merged = new SsisScriptContract
        {
            Inputs = inputs,
            Outputs = outputs,
            InputColumns = inputColumns,
            OutputColumns = outputColumns,
        };

        return new ScannedScriptContract(
            merged,
            declaringNs,
            declaringClass,
            entryKind,
            entryMethodReturn,
            definesAttrs,
            members,
            diagnostics);
    }

    /// <summary>
    /// Validates a per-package <see cref="VariaScriptBinding"/> against a scanned <see cref="SsisScriptContract"/>
    /// and the target package's available variables and Data Flow columns.
    /// </summary>
    public static IReadOnlyList<ScriptContractDiagnostic> ValidateBindings(
        SsisScriptContract contract,
        VariaScriptBinding? binding,
        IEnumerable<string>? availableVariables = null,
        IEnumerable<string>? availableInputColumns = null,
        IEnumerable<string>? availableOutputColumns = null)
    {
        ArgumentNullException.ThrowIfNull(contract);
        var diagnostics = new List<ScriptContractDiagnostic>();

        var varSet = availableVariables is null
            ? null
            : new HashSet<string>(availableVariables, StringComparer.OrdinalIgnoreCase);
        var inColSet = availableInputColumns is null
            ? null
            : new HashSet<string>(availableInputColumns, StringComparer.OrdinalIgnoreCase);
        var outColSet = availableOutputColumns is null
            ? null
            : new HashSet<string>(availableOutputColumns, StringComparer.OrdinalIgnoreCase);

        var varBindings = binding?.VariableBindings;
        var inColBindings = binding?.InputColumnBindings;
        var outColBindings = binding?.OutputColumnBindings;

        foreach (var slot in contract.Inputs)
        {
            if (!TryGetBoundTarget(varBindings, slot.Name, out var boundVar))
            {
                if (slot.Required && string.IsNullOrEmpty(slot.DefaultValue))
                {
                    diagnostics.Add(new ScriptContractDiagnostic(
                        "VARIA_BINDING_001",
                        "error",
                        slot.Name,
                        $"Required input variable contract slot '{slot.Name}' ({slot.ClrType}) is not bound."));
                }
            }
            else if (varSet is not null && !MatchesVariable(varSet, boundVar))
            {
                diagnostics.Add(new ScriptContractDiagnostic(
                    "VARIA_BINDING_002",
                    "warning",
                    slot.Name,
                    $"Bound input variable '{boundVar}' for slot '{slot.Name}' was not found in package variables or project parameters."));
            }
        }

        foreach (var slot in contract.Outputs)
        {
            if (!TryGetBoundTarget(varBindings, slot.Name, out var boundVar))
            {
                if (slot.Required)
                {
                    diagnostics.Add(new ScriptContractDiagnostic(
                        "VARIA_BINDING_003",
                        "error",
                        slot.Name,
                        $"Required output variable contract slot '{slot.Name}' ({slot.ClrType}) is not bound."));
                }
            }
            else if (varSet is not null && !MatchesVariable(varSet, boundVar))
            {
                diagnostics.Add(new ScriptContractDiagnostic(
                    "VARIA_BINDING_004",
                    "warning",
                    slot.Name,
                    $"Bound output variable '{boundVar}' for slot '{slot.Name}' was not found in package variables."));
            }
        }

        foreach (var col in contract.InputColumns)
        {
            if (!TryGetBoundTarget(inColBindings, col.Name, out var boundCol))
            {
                if (col.Required)
                {
                    diagnostics.Add(new ScriptContractDiagnostic(
                        "VARIA_BINDING_005",
                        "error",
                        col.Name,
                        $"Required input column contract slot '{col.Name}' ({col.ClrType}) is not bound."));
                }
            }
            else if (inColSet is not null && !inColSet.Contains(boundCol))
            {
                diagnostics.Add(new ScriptContractDiagnostic(
                    "VARIA_BINDING_006",
                    "warning",
                    col.Name,
                    $"Bound input column '{boundCol}' for slot '{col.Name}' was not found on the component input."));
            }
        }

        foreach (var col in contract.OutputColumns)
        {
            if (!TryGetBoundTarget(outColBindings, col.Name, out var boundCol))
            {
                if (col.Required)
                {
                    diagnostics.Add(new ScriptContractDiagnostic(
                        "VARIA_BINDING_007",
                        "error",
                        col.Name,
                        $"Required output column contract slot '{col.Name}' ({col.ClrType}) is not bound."));
                }
            }
            else if (outColSet is not null && !outColSet.Contains(boundCol))
            {
                diagnostics.Add(new ScriptContractDiagnostic(
                    "VARIA_BINDING_008",
                    "warning",
                    col.Name,
                    $"Bound output column '{boundCol}' for slot '{col.Name}' was not found on the component output."));
            }
        }

        return diagnostics;
    }

    /// <summary>
    /// Computes a deterministic SHA-256 hex digest of a package's per-target <see cref="VariaScriptBinding"/>
    /// so multi-package <c>.ispac</c> memoization invalidates whenever any variable or column binding changes.
    /// </summary>
    public static string ComputeBindingHash(VariaScriptBinding? binding)
    {
        if (binding is null)
        {
            return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes("none")));
        }

        var sb = new StringBuilder(512);
        sb.Append("kind=").Append(binding.Kind).Append('\n');
        sb.Append("project=").Append(binding.ProjectName).Append('\n');
        sb.Append("source=").Append(binding.SourcePath).Append('\n');
        sb.Append("tier=").Append(binding.Tier).Append('\n');
        sb.Append("linked=").Append(binding.IsLinked == true ? "1" : "0").Append('\n');
        AppendMap(sb, "vars", binding.VariableBindings);
        AppendMap(sb, "inCols", binding.InputColumnBindings);
        AppendMap(sb, "outCols", binding.OutputColumnBindings);

        return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(sb.ToString())));
    }

    private static void AppendMap(StringBuilder sb, string label, SortedDictionary<string, string>? map)
    {
        sb.Append(label).Append(":\n");
        if (map is null || map.Count == 0)
        {
            return;
        }
        foreach (var (k, v) in map.OrderBy(p => p.Key, StringComparer.Ordinal))
        {
            sb.Append("  ").Append(k).Append('=').Append(v).Append('\n');
        }
    }

    private static bool TryGetBoundTarget(SortedDictionary<string, string>? map, string slotName, out string value)
    {
        value = string.Empty;
        if (map is null || map.Count == 0)
        {
            return false;
        }
        if (map.TryGetValue(slotName, out var exact) && !string.IsNullOrWhiteSpace(exact))
        {
            value = exact.Trim();
            return true;
        }
        foreach (var (k, v) in map)
        {
            if (k.Equals(slotName, StringComparison.OrdinalIgnoreCase) && !string.IsNullOrWhiteSpace(v))
            {
                value = v.Trim();
                return true;
            }
        }
        return false;
    }

    private static bool MatchesVariable(HashSet<string> available, string boundVar)
    {
        if (available.Contains(boundVar))
        {
            return true;
        }
        var stripped = boundVar.StartsWith("User::", StringComparison.OrdinalIgnoreCase)
            ? boundVar[6..]
            : "User::" + boundVar;
        return available.Contains(stripped);
    }

    private static ScriptContractEntryKind DetectEntryKind(
        string baseClause,
        string sourceText,
        string manifestKind,
        out string? entryReturnType)
    {
        entryReturnType = null;
        if (!string.IsNullOrWhiteSpace(baseClause))
        {
            if (baseClause.Contains("VariaScriptTask", StringComparison.Ordinal))
            {
                return ScriptContractEntryKind.TierBTask;
            }
            if (baseClause.Contains("VariaTransformComponent", StringComparison.Ordinal))
            {
                return ScriptContractEntryKind.TierBTransform;
            }
            if (baseClause.Contains("VariaSourceComponent", StringComparison.Ordinal))
            {
                return ScriptContractEntryKind.TierBSource;
            }
            if (baseClause.Contains("VariaDestinationComponent", StringComparison.Ordinal))
            {
                return ScriptContractEntryKind.TierBDestination;
            }
        }

        var procMatch = ProcessRowMethodRegex.Match(sourceText);
        if (procMatch.Success)
        {
            entryReturnType = "void";
            return ScriptContractEntryKind.AttributeScriptComponent;
        }

        var execMatch = ExecuteMethodRegex.Match(sourceText);
        if (execMatch.Success)
        {
            entryReturnType = execMatch.Groups[1].Value;
            return manifestKind.Equals("scriptComponent", StringComparison.OrdinalIgnoreCase)
                ? ScriptContractEntryKind.AttributeScriptComponent
                : ScriptContractEntryKind.AttributeScriptTask;
        }

        return ScriptContractEntryKind.None;
    }

    private static (string? Name, string? Description, string? DefaultValue, bool Required, bool ReadWrite) ParseAttributeArgs(string rawArgs)
    {
        if (string.IsNullOrWhiteSpace(rawArgs))
        {
            return (null, null, null, true, false);
        }

        string? name = null;
        string? description = null;
        string? defaultValue = null;
        var required = true;
        var readWrite = false;

        var posMatch = PositionalStringRegex.Match(rawArgs);
        if (posMatch.Success)
        {
            name = posMatch.Groups[1].Value;
        }

        foreach (Match m in NamedArgStringRegex.Matches(rawArgs))
        {
            var key = m.Groups[1].Value;
            var val = m.Groups[2].Value;
            if (key == "Name") name = val;
            else if (key == "Description") description = val;
            else if (key == "DefaultValue") defaultValue = val;
        }

        foreach (Match m in NamedArgBoolRegex.Matches(rawArgs))
        {
            var key = m.Groups[1].Value;
            var val = m.Groups[2].Value == "true";
            if (key == "Required") required = val;
            else if (key == "ReadWrite") readWrite = val;
        }

        return (name, description, defaultValue, required, readWrite);
    }

    private static string NormalizeTypeName(string raw)
    {
        var sb = new StringBuilder(raw.Length);
        foreach (var ch in raw.Trim())
        {
            if (!char.IsWhiteSpace(ch))
            {
                sb.Append(ch);
            }
        }
        var cleaned = sb.ToString();
        return cleaned.Length == 0 ? "object" : cleaned;
    }

    private static int CountLinesUpTo(string text, int index)
    {
        var lines = 1;
        var limit = Math.Min(index, text.Length);
        for (var i = 0; i < limit; i++)
        {
            if (text[i] == '\n') lines++;
        }
        return lines;
    }

    /// <summary>
    /// Strips <c>//</c> and <c>/* ... */</c> comments while preserving line counts and string literals,
    /// preventing commented-out attributes from being mis-scanned.
    /// </summary>
    private static string StripCommentsPreservingNewlines(string source)
    {
        var sb = new StringBuilder(source.Length);
        var i = 0;
        var n = source.Length;
        while (i < n)
        {
            var ch = source[i];
            // Verbatim string literals: @"...", $@"...", @$"..." (where "" escapes a quote and \ is literal)
            var isVerbatim = (ch == '@' && i + 1 < n && source[i + 1] == '"')
                || (ch == '$' && i + 2 < n && source[i + 1] == '@' && source[i + 2] == '"')
                || (ch == '@' && i + 2 < n && source[i + 1] == '$' && source[i + 2] == '"');
            if (isVerbatim)
            {
                var prefixLen = ch == '@' && source[i + 1] == '"' ? 2 : 3;
                sb.Append(source, i, prefixLen);
                i += prefixLen;
                while (i < n)
                {
                    var cur = source[i];
                    sb.Append(cur);
                    i++;
                    if (cur == '"')
                    {
                        if (i < n && source[i] == '"')
                        {
                            sb.Append('"');
                            i++;
                            continue;
                        }
                        break;
                    }
                }
                continue;
            }
            if (ch == '"' || ch == '\'')
            {
                var quote = ch;
                sb.Append(ch);
                i++;
                while (i < n)
                {
                    var cur = source[i];
                    sb.Append(cur);
                    i++;
                    if (cur == '\\' && i < n)
                    {
                        sb.Append(source[i]);
                        i++;
                        continue;
                    }
                    if (cur == quote)
                    {
                        break;
                    }
                }
                continue;
            }
            if (ch == '/' && i + 1 < n && source[i + 1] == '/')
            {
                i += 2;
                while (i < n && source[i] != '\n')
                {
                    i++;
                }
                continue;
            }
            if (ch == '/' && i + 1 < n && source[i + 1] == '*')
            {
                i += 2;
                while (i + 1 < n && !(source[i] == '*' && source[i + 1] == '/'))
                {
                    if (source[i] == '\n') sb.Append('\n');
                    i++;
                }
                if (i + 1 < n) i += 2;
                continue;
            }
            sb.Append(ch);
            i++;
        }
        return sb.ToString();
    }
}
