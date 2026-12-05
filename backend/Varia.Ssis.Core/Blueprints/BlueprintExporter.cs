using System.Text.RegularExpressions;
using System.Xml.Linq;
using Varia.Ssis.Core.DataFlow;
using Varia.Ssis.Core.Scripts;

namespace Varia.Ssis.Core.Blueprints;

public sealed record BlueprintExportOptions(
    string Name,
    string Description = "",
    string Version = "1.0.0",
    IReadOnlyList<ConnectionManagerDocument>? ProjectConnectionManagers = null);

public sealed record BlueprintExportResult(
    BlueprintManifest Manifest,
    string FragmentXml,
    BlueprintLayoutDocument Layout,
    IReadOnlyDictionary<string, string> EmbeddedScriptFiles);

/// <summary>
/// Exports selected Control Flow executables (containers, tasks, constraints, event handlers) or Data Flow
/// sub-graphs into portable <c>blueprints/&lt;Name&gt;/</c> fragments with auto-discovered typed slots and
/// unconditional secret/credential/<c>Sensitive="1"</c>/<c>&lt;EncryptedData&gt;</c> stripping.
/// </summary>
public static partial class BlueprintExporter
{
    private static readonly XName FragmentRootName = "VariaBlueprintFragment";

    private static readonly HashSet<string> ExtraSensitiveKeyNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "Password",
        "Pwd",
        "Access Token",
        "AccessToken",
        "SharedAccessKey",
        "SharedAccessSignature",
        "AccountKey",
        "ClientSecret",
        "Client Secret",
        "User Secret",
        "UserSecret",
        "ApiKey",
        "Api Key",
        "Token",
        "Secret",
    };

    [GeneratedRegex(@"@\[(\$Project|\$Package|User)::([A-Za-z_][A-Za-z0-9_]*)\]|(\$Project|\$Package|User)::([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])", RegexOptions.IgnoreCase)]
    private static partial Regex ParamOrVarRefRegex();

    public static BlueprintExportResult ExportControlFlow(
        DtsxPackage package,
        IReadOnlyCollection<string> selectedExecutableIds,
        BlueprintExportOptions options,
        VariaLayoutSidecar? sidecar = null,
        string? solutionRoot = null)
    {
        ArgumentNullException.ThrowIfNull(package);
        ArgumentNullException.ThrowIfNull(selectedExecutableIds);
        ArgumentNullException.ThrowIfNull(options);

        var safeName = BlueprintStore.ValidateBlueprintName(options.Name);
        if (selectedExecutableIds.Count == 0)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Select at least one Control Flow task or container to save as a blueprint.");
        }

        var selectedSet = new HashSet<string>(selectedExecutableIds, StringComparer.OrdinalIgnoreCase);

        // Find the scope (package root or a container) that holds the selected executables.
        var (scopeExecs, scopeConstraints) = LocateControlFlowScope(package, selectedSet);
        var matchedExecs = scopeExecs
            .Where(e => MatchesSelection(e, selectedSet))
            .ToList();

        if (matchedExecs.Count == 0)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "None of the selected Control Flow items were found in the package.");
        }

        var matchedKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var exec in matchedExecs)
        {
            if (!string.IsNullOrWhiteSpace(exec.DtsId)) matchedKeys.Add(exec.DtsId);
            if (!string.IsNullOrWhiteSpace(exec.RefId)) matchedKeys.Add(exec.RefId);
            matchedKeys.Add(exec.ObjectName);
        }

        var matchedConstraints = scopeConstraints
            .Where(pc => matchedKeys.Contains(pc.From) && matchedKeys.Contains(pc.To))
            .ToList();

        // Deep-clone via canonical XML round-trip and unconditionally strip every sensitive value / credential / encrypted element.
        var clonedExecs = new List<DtsxExecutable>(matchedExecs.Count);
        foreach (var exec in matchedExecs)
        {
            var rawEl = DtsxSerializer.WriteExecutable(exec, stripSensitive: true);
            ScrubElementDeep(rawEl);
            var cloned = DtsxSerializer.ParseExecutable(rawEl);
            StripSensitiveAndBinariesDeep(cloned);
            clonedExecs.Add(cloned);
        }

        var clonedConstraints = new List<DtsxPrecedenceConstraint>(matchedConstraints.Count);
        if (matchedConstraints.Count > 0)
        {
            var pcContainer = DtsxSerializer.WritePrecedenceConstraints(matchedConstraints);
            ScrubElementDeep(pcContainer);
            DtsxSerializer.ParsePrecedenceConstraints(pcContainer, clonedConstraints);
        }

        // Build connection index from package + project connection managers.
        var connIndex = BuildConnectionIndex(package, options.ProjectConnectionManagers);
        var slots = new BlueprintSlots();
        var scripts = new List<BlueprintScriptRef>();
        var embeddedScriptFiles = new Dictionary<string, string>(StringComparer.Ordinal);
        var seenConnSlots = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenParamSlots = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenVarSlots = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var localDefinedVars = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var exec in clonedExecs)
        {
            CollectLocalVariables(exec, localDefinedVars);
        }

        foreach (var exec in clonedExecs)
        {
            DiscoverSlotsFromExecutable(
                exec,
                connIndex,
                localDefinedVars,
                slots,
                seenConnSlots,
                seenParamSlots,
                seenVarSlots,
                sidecar,
                solutionRoot,
                scripts,
                embeddedScriptFiles);
        }

        foreach (var pc in clonedConstraints)
        {
            DiscoverParamAndVarRefs(pc.Expression, localDefinedVars, slots, seenParamSlots, seenVarSlots);
        }

        // Build normalized layout relative to (0, 0).
        var layout = BuildNormalizedControlFlowLayout(clonedExecs, sidecar);

        // Emit canonical XML fragment.
        var root = new XElement(
            FragmentRootName,
            new XAttribute("kind", BlueprintKinds.ControlFlow),
            new XAttribute("schemaVersion", BlueprintLimits.CurrentSchemaVersion),
            new XAttribute(XNamespace.Xmlns + "DTS", SsisNamespaces.Dts.NamespaceName));

        var execsEl = new XElement(SsisNamespaces.Dts + "Executables");
        foreach (var exec in clonedExecs)
        {
            var el = DtsxSerializer.WriteExecutable(exec, stripSensitive: true);
            ScrubElementDeep(el);
            execsEl.Add(el);
        }
        root.Add(execsEl);

        if (clonedConstraints.Count > 0)
        {
            var pcsEl = DtsxSerializer.WritePrecedenceConstraints(clonedConstraints);
            ScrubElementDeep(pcsEl);
            root.Add(pcsEl);
        }

        DisambiguateParameterSlotNames(slots);

        var fragmentXml = SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(root));
        var manifest = new BlueprintManifest
        {
            SchemaVersion = BlueprintLimits.CurrentSchemaVersion,
            Name = safeName,
            Description = options.Description?.Trim() ?? string.Empty,
            Kind = BlueprintKinds.ControlFlow,
            Version = string.IsNullOrWhiteSpace(options.Version) ? "1.0.0" : options.Version.Trim(),
            Slots = slots,
            GraphFile = BlueprintManifest.DefaultGraphFileName,
            LayoutFile = BlueprintManifest.DefaultLayoutFileName,
            Scripts = scripts.Count > 0 ? scripts : null,
            NodeCount = CountExecutables(clonedExecs),
            EdgeCount = CountConstraints(clonedExecs, clonedConstraints),
        };

        return new BlueprintExportResult(manifest, fragmentXml, layout, embeddedScriptFiles);
    }

    public static BlueprintExportResult ExportDataFlow(
        DtsxPackage package,
        DtsxExecutable dataFlowTask,
        IReadOnlyCollection<string> selectedComponentIds,
        BlueprintExportOptions options,
        VariaLayoutSidecar? sidecar = null,
        string? solutionRoot = null)
    {
        ArgumentNullException.ThrowIfNull(package);
        ArgumentNullException.ThrowIfNull(dataFlowTask);
        ArgumentNullException.ThrowIfNull(selectedComponentIds);
        ArgumentNullException.ThrowIfNull(options);

        var safeName = BlueprintStore.ValidateBlueprintName(options.Name);
        if (dataFlowTask.DataFlow is null)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Task '{dataFlowTask.ObjectName}' does not contain a Data Flow pipeline.");
        }
        if (selectedComponentIds.Count == 0)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Select at least one Data Flow component to save as a blueprint.");
        }

        var selectedSet = new HashSet<string>(selectedComponentIds, StringComparer.OrdinalIgnoreCase);
        var sourcePipeline = dataFlowTask.DataFlow;

        var matchedComponents = sourcePipeline.Components
            .Where(c => MatchesComponentSelection(c, selectedSet))
            .ToList();
        if (matchedComponents.Count == 0)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "None of the selected Data Flow components were found in the pipeline.");
        }

        var outputEndpointKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var inputEndpointKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var comp in matchedComponents)
        {
            foreach (var o in comp.Outputs)
            {
                if (!string.IsNullOrWhiteSpace(o.Id)) outputEndpointKeys.Add(o.Id);
                if (!string.IsNullOrWhiteSpace(o.RefId)) outputEndpointKeys.Add(o.RefId);
            }
            foreach (var i in comp.Inputs)
            {
                if (!string.IsNullOrWhiteSpace(i.Id)) inputEndpointKeys.Add(i.Id);
                if (!string.IsNullOrWhiteSpace(i.RefId)) inputEndpointKeys.Add(i.RefId);
            }
        }

        var matchedPaths = sourcePipeline.Paths
            .Where(p => outputEndpointKeys.Contains(p.StartId) && inputEndpointKeys.Contains(p.EndId))
            .ToList();

        // Deep-clone pipeline fragment and unconditionally strip all sensitive data & script binaries.
        var tempPipeline = new DtsxDataFlowPipeline { Version = sourcePipeline.Version ?? "1" };
        tempPipeline.Components.AddRange(matchedComponents);
        tempPipeline.Paths.AddRange(matchedPaths);

        var rawPipelineEl = tempPipeline.ToElement(stripSensitive: true);
        ScrubElementDeep(rawPipelineEl);
        var clonedPipeline = DtsxDataFlowPipeline.Parse(rawPipelineEl);
        clonedPipeline.StripSensitive();
        foreach (var comp in clonedPipeline.Components)
        {
            if (ScriptComponentCodec.IsScriptComponent(comp))
            {
                ScriptComponentCodec.StripBinaries(comp);
            }
        }

        var connIndex = BuildConnectionIndex(package, options.ProjectConnectionManagers);
        var slots = new BlueprintSlots();
        var scripts = new List<BlueprintScriptRef>();
        var embeddedScriptFiles = new Dictionary<string, string>(StringComparer.Ordinal);
        var seenConnSlots = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenParamSlots = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var seenVarSlots = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var emptyLocalVars = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        // Identify all lineageIds produced internally by the exported components.
        var internalOutputLineageIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var comp in clonedPipeline.Components)
        {
            foreach (var output in comp.Outputs)
            {
                foreach (var col in output.OutputColumns)
                {
                    if (!string.IsNullOrWhiteSpace(col.LineageId))
                    {
                        internalOutputLineageIds.Add(col.LineageId.Trim());
                    }
                }
            }
        }

        // Also index upstream columns from the original pipeline so external input column slots get accurate names & types.
        var originalColByLineage = new Dictionary<string, DtsxPipelineColumn>(StringComparer.OrdinalIgnoreCase);
        foreach (var comp in sourcePipeline.Components)
        {
            foreach (var output in comp.Outputs)
            {
                foreach (var col in output.OutputColumns)
                {
                    if (!string.IsNullOrWhiteSpace(col.LineageId))
                    {
                        originalColByLineage.TryAdd(col.LineageId.Trim(), col);
                    }
                }
            }
        }

        var seenInputColLineages = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var usedInputColSlotNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var comp in clonedPipeline.Components)
        {
            DiscoverSlotsFromDataFlowComponent(
                comp,
                connIndex,
                emptyLocalVars,
                slots,
                seenConnSlots,
                seenParamSlots,
                seenVarSlots,
                sidecar,
                solutionRoot,
                scripts,
                embeddedScriptFiles);

            foreach (var input in comp.Inputs)
            {
                foreach (var inCol in input.InputColumns)
                {
                    var lid = inCol.LineageId?.Trim();
                    if (string.IsNullOrWhiteSpace(lid) || internalOutputLineageIds.Contains(lid))
                    {
                        continue;
                    }
                    if (!seenInputColLineages.Add(lid))
                    {
                        continue;
                    }

                    originalColByLineage.TryGetValue(lid, out var origOutCol);
                    var baseColName = !string.IsNullOrWhiteSpace(inCol.CachedName)
                        ? inCol.CachedName!
                        : (!string.IsNullOrWhiteSpace(inCol.Name)
                            ? inCol.Name
                            : (!string.IsNullOrWhiteSpace(origOutCol?.Name) ? origOutCol!.Name : $"Column_{slots.InputColumns.Count + 1}"));
                    var slotName = MakeUniqueName(baseColName, usedInputColSlotNames);

                    slots.InputColumns.Add(new BlueprintInputColumnSlot(
                        Name: slotName,
                        OriginalLineageId: lid,
                        DataType: inCol.DataType ?? origOutCol?.DataType,
                        Length: inCol.Length ?? origOutCol?.Length,
                        Precision: inCol.Precision ?? origOutCol?.Precision,
                        Scale: inCol.Scale ?? origOutCol?.Scale,
                        CodePage: inCol.CodePage ?? origOutCol?.CodePage,
                        Required: true,
                        Description: $"Upstream input column for {comp.Name}"));
                }
            }
        }

        var layout = BuildNormalizedDataFlowLayout(clonedPipeline.Components, dataFlowTask, sidecar);

        var finalPipelineEl = clonedPipeline.ToElement(stripSensitive: true);
        ScrubElementDeep(finalPipelineEl);
        var root = new XElement(
            FragmentRootName,
            new XAttribute("kind", BlueprintKinds.DataFlow),
            new XAttribute("schemaVersion", BlueprintLimits.CurrentSchemaVersion),
            finalPipelineEl);

        DisambiguateParameterSlotNames(slots);

        var fragmentXml = SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(root));
        var manifest = new BlueprintManifest
        {
            SchemaVersion = BlueprintLimits.CurrentSchemaVersion,
            Name = safeName,
            Description = options.Description?.Trim() ?? string.Empty,
            Kind = BlueprintKinds.DataFlow,
            Version = string.IsNullOrWhiteSpace(options.Version) ? "1.0.0" : options.Version.Trim(),
            Slots = slots,
            GraphFile = BlueprintManifest.DefaultGraphFileName,
            LayoutFile = BlueprintManifest.DefaultLayoutFileName,
            Scripts = scripts.Count > 0 ? scripts : null,
            NodeCount = clonedPipeline.Components.Count,
            EdgeCount = clonedPipeline.Paths.Count,
        };

        return new BlueprintExportResult(manifest, fragmentXml, layout, embeddedScriptFiles);
    }

    internal static void ScrubElementDeep(XElement root)
    {
        // 1. Remove any <EncryptedData>, <CipherValue>, <DTS:Password>, <SSIS:Password>, <Password>, or Sensitive="1" elements.
        var elementsToRemove = new List<XElement>();
        foreach (var el in root.Descendants())
        {
            var local = el.Name.LocalName;
            if (local.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase)
                || local.Equals("CipherValue", StringComparison.OrdinalIgnoreCase)
                || local.Equals("Password", StringComparison.OrdinalIgnoreCase)
                || local.Equals("BinaryItem", StringComparison.OrdinalIgnoreCase))
            {
                elementsToRemove.Add(el);
                continue;
            }

            if (IsSensitiveElement(el))
            {
                // For <DTS:VariableValue> or <property state="encrypted">, clear value & sensitive attrs rather than breaking parent schema.
                if (local.Equals("VariableValue", StringComparison.OrdinalIgnoreCase)
                    || local.Equals("Property", StringComparison.OrdinalIgnoreCase)
                    || local.Equals("property", StringComparison.Ordinal))
                {
                    el.Value = string.Empty;
                    RemoveSensitiveAttributes(el);
                }
                else
                {
                    elementsToRemove.Add(el);
                }
                continue;
            }

            // Sanitize attributes on surviving elements (plaintext credentials, passwords, connection strings).
            SanitizeElementAttributes(el);
        }

        foreach (var el in elementsToRemove)
        {
            if (el.Parent is not null)
            {
                el.Remove();
            }
        }

        SanitizeElementAttributes(root);
    }

    private static bool IsSensitiveElement(XElement el)
    {
        foreach (var attr in el.Attributes())
        {
            var local = attr.Name.LocalName;
            if (local.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
                && (attr.Value == "1" || attr.Value.Equals("true", StringComparison.OrdinalIgnoreCase)))
            {
                return true;
            }
            if (local.Equals("state", StringComparison.OrdinalIgnoreCase)
                && attr.Value.Equals("encrypted", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static void RemoveSensitiveAttributes(XElement el)
    {
        var attrs = el.Attributes()
            .Where(a =>
                a.Name.LocalName.Equals("Salt", StringComparison.OrdinalIgnoreCase)
                || a.Name.LocalName.Equals("IV", StringComparison.OrdinalIgnoreCase)
                || a.Name.LocalName.Equals("Password", StringComparison.OrdinalIgnoreCase)
                || (a.Name.LocalName.Equals("state", StringComparison.OrdinalIgnoreCase)
                    && a.Value.Equals("encrypted", StringComparison.OrdinalIgnoreCase)))
            .ToList();
        foreach (var attr in attrs)
        {
            attr.Remove();
        }
    }

    private static void SanitizeElementAttributes(XElement el)
    {
        var toRemove = new List<XAttribute>();
        foreach (var attr in el.Attributes())
        {
            var local = attr.Name.LocalName;
            if (local.Equals("Salt", StringComparison.OrdinalIgnoreCase)
                || local.Equals("IV", StringComparison.OrdinalIgnoreCase)
                || local.Equals("Password", StringComparison.OrdinalIgnoreCase)
                || local.Equals("Pwd", StringComparison.OrdinalIgnoreCase)
                || local.Equals("ClientSecret", StringComparison.OrdinalIgnoreCase)
                || local.Equals("AccountKey", StringComparison.OrdinalIgnoreCase)
                || local.Equals("AccessToken", StringComparison.OrdinalIgnoreCase)
                || local.Equals("ApiKey", StringComparison.OrdinalIgnoreCase))
            {
                toRemove.Add(attr);
                continue;
            }

            if (local.Contains("ConnectionString", StringComparison.OrdinalIgnoreCase)
                || LooksLikeConnectionStringWithSecret(attr.Value))
            {
                attr.Value = StripAllSecretKeys(attr.Value);
            }
        }

        foreach (var attr in toRemove)
        {
            attr.Remove();
        }

        // Also sanitize plain text inside <property> elements and any other leaf element (e.g. <DTS:VariableValue>)
        // that carries connection-string secrets.
        if (!el.HasElements)
        {
            if (el.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase))
            {
                var propName = el.Attribute("name")?.Value ?? string.Empty;
                if (ExtraSensitiveKeyNames.Contains(propName)
                    || propName.Contains("Password", StringComparison.OrdinalIgnoreCase)
                    || propName.Contains("Secret", StringComparison.OrdinalIgnoreCase)
                    || propName.Contains("ApiKey", StringComparison.OrdinalIgnoreCase)
                    || propName.Contains("AccessToken", StringComparison.OrdinalIgnoreCase))
                {
                    el.Value = string.Empty;
                }
                else if (LooksLikeConnectionStringWithSecret(el.Value))
                {
                    el.Value = StripAllSecretKeys(el.Value);
                }
            }
            else if (LooksLikeConnectionStringWithSecret(el.Value))
            {
                el.Value = StripAllSecretKeys(el.Value);
            }
        }
    }

    private static bool LooksLikeConnectionStringWithSecret(string value)
    {
        if (string.IsNullOrEmpty(value) || !value.Contains('='))
        {
            return false;
        }
        foreach (var segment in SplitConnectionStringSegments(value))
        {
            if (TryExtractConnectionStringKey(segment, out var key) && IsSensitiveConnectionKey(key))
            {
                return true;
            }
        }
        return false;
    }

    private static string StripAllSecretKeys(string value)
    {
        if (string.IsNullOrEmpty(value)) return string.Empty;
        var segments = SplitConnectionStringSegments(value);
        var kept = new List<string>(segments.Count);
        foreach (var segment in segments)
        {
            var trimmed = segment.Trim();
            if (trimmed.Length == 0) continue;
            if (TryExtractConnectionStringKey(trimmed, out var key) && IsSensitiveConnectionKey(key))
            {
                continue;
            }
            kept.Add(segment);
        }
        if (kept.Count == 0) return string.Empty;
        var hadTrailing = value.TrimEnd().EndsWith(';');
        var joined = string.Join(';', kept);
        var sanitized = ConnectionStringSanitizer.StripSensitiveKeys(joined);
        if (sanitized.Length == 0) return string.Empty;
        return hadTrailing && !sanitized.EndsWith(';') ? sanitized + ";" : sanitized;
    }

    private static bool IsSensitiveConnectionKey(string key) =>
        ExtraSensitiveKeyNames.Contains(key);

    private static List<string> SplitConnectionStringSegments(string value)
    {
        var segments = new List<string>();
        var start = 0;
        var inSingle = false;
        var inDouble = false;

        for (var i = 0; i < value.Length; i++)
        {
            var ch = value[i];
            if (inSingle)
            {
                if (ch == '\'')
                {
                    if (i + 1 < value.Length && value[i + 1] == '\'')
                    {
                        i++; // escaped single quote ''
                    }
                    else
                    {
                        inSingle = false;
                    }
                }
            }
            else if (inDouble)
            {
                if (ch == '"')
                {
                    if (i + 1 < value.Length && value[i + 1] == '"')
                    {
                        i++; // escaped double quote ""
                    }
                    else
                    {
                        inDouble = false;
                    }
                }
            }
            else if (ch == '\'')
            {
                inSingle = true;
            }
            else if (ch == '"')
            {
                inDouble = true;
            }
            else if (ch == ';')
            {
                segments.Add(value[start..i]);
                start = i + 1;
            }
        }

        if (start < value.Length)
        {
            segments.Add(value[start..]);
        }

        return segments;
    }

    private static bool TryExtractConnectionStringKey(string segment, out string key)
    {
        var inSingle = false;
        var inDouble = false;
        for (var i = 0; i < segment.Length; i++)
        {
            var ch = segment[i];
            if (inSingle)
            {
                if (ch == '\'')
                {
                    if (i + 1 < segment.Length && segment[i + 1] == '\'') i++;
                    else inSingle = false;
                }
            }
            else if (inDouble)
            {
                if (ch == '"')
                {
                    if (i + 1 < segment.Length && segment[i + 1] == '"') i++;
                    else inDouble = false;
                }
            }
            else if (ch == '\'')
            {
                inSingle = true;
            }
            else if (ch == '"')
            {
                inDouble = true;
            }
            else if (ch == '=')
            {
                var rawKey = segment[..i].Trim();
                if (rawKey.Length >= 2 && ((rawKey[0] == '"' && rawKey[^1] == '"') || (rawKey[0] == '\'' && rawKey[^1] == '\'')))
                {
                    rawKey = rawKey[1..^1].Trim();
                }
                if (rawKey.Length > 0)
                {
                    key = rawKey;
                    return true;
                }
                break;
            }
        }
        key = string.Empty;
        return false;
    }

    private static void StripSensitiveAndBinariesDeep(DtsxExecutable exec)
    {
        foreach (var v in exec.Variables)
        {
            if (v.Sensitive)
            {
                v.Value = string.Empty;
                v.Salt = null;
                v.Iv = null;
                v.RawEncryptedElement = null;
            }
            else if (!string.IsNullOrEmpty(v.Value) && LooksLikeConnectionStringWithSecret(v.Value))
            {
                v.Value = StripAllSecretKeys(v.Value);
            }
            DtsxDataFlowPipeline.StripSensitiveList(v.UnknownElements);
        }

        if (exec.RawObjectData is not null)
        {
            ScrubElementDeep(exec.RawObjectData);
        }
        if (ScriptTaskProjectCodec.IsScriptTask(exec))
        {
            ScriptTaskProjectCodec.StripBinaries(exec);
        }

        if (exec.DataFlow is not null)
        {
            exec.DataFlow.StripSensitive();
            foreach (var comp in exec.DataFlow.Components)
            {
                if (ScriptComponentCodec.IsScriptComponent(comp))
                {
                    ScriptComponentCodec.StripBinaries(comp);
                }
            }
        }

        foreach (var child in exec.Executables)
        {
            StripSensitiveAndBinariesDeep(child);
        }
        foreach (var eh in exec.EventHandlers)
        {
            foreach (var v in eh.Variables)
            {
                if (v.Sensitive)
                {
                    v.Value = string.Empty;
                    v.Salt = null;
                    v.Iv = null;
                    v.RawEncryptedElement = null;
                }
            }
            foreach (var child in eh.Executables)
            {
                StripSensitiveAndBinariesDeep(child);
            }
        }
    }

    private static (List<DtsxExecutable> Execs, List<DtsxPrecedenceConstraint> Constraints) LocateControlFlowScope(
        DtsxPackage package,
        HashSet<string> selectedIds)
    {
        if (package.Executables.Any(e => MatchesSelection(e, selectedIds)))
        {
            return (package.Executables, package.PrecedenceConstraints);
        }

        var stack = new Stack<DtsxExecutable>(package.Executables);
        while (stack.Count > 0)
        {
            var container = stack.Pop();
            if (container.Executables.Any(e => MatchesSelection(e, selectedIds)))
            {
                return (container.Executables, container.PrecedenceConstraints);
            }
            foreach (var child in container.Executables)
            {
                stack.Push(child);
            }
        }

        return (package.Executables, package.PrecedenceConstraints);
    }

    private static bool MatchesSelection(DtsxExecutable exec, HashSet<string> selectedIds) =>
        (!string.IsNullOrWhiteSpace(exec.DtsId) && selectedIds.Contains(exec.DtsId))
        || (!string.IsNullOrWhiteSpace(exec.RefId) && selectedIds.Contains(exec.RefId))
        || selectedIds.Contains(exec.ObjectName);

    private static bool MatchesComponentSelection(DtsxPipelineComponent comp, HashSet<string> selectedIds) =>
        (!string.IsNullOrWhiteSpace(comp.RefId) && selectedIds.Contains(comp.RefId))
        || (!string.IsNullOrWhiteSpace(comp.Id) && selectedIds.Contains(comp.Id))
        || selectedIds.Contains(comp.Name);

    private static Dictionary<string, ConnectionManagerDocument> BuildConnectionIndex(
        DtsxPackage package,
        IReadOnlyList<ConnectionManagerDocument>? projectConnections)
    {
        var map = new Dictionary<string, ConnectionManagerDocument>(StringComparer.OrdinalIgnoreCase);
        void Add(ConnectionManagerDocument c)
        {
            if (!string.IsNullOrWhiteSpace(c.DtsId)) map.TryAdd(c.DtsId, c);
            if (!string.IsNullOrWhiteSpace(c.RefId)) map.TryAdd(c.RefId, c);
            if (!string.IsNullOrWhiteSpace(c.ObjectName)) map.TryAdd(c.ObjectName, c);
        }
        foreach (var c in package.ConnectionManagers) Add(c);
        if (projectConnections is not null)
        {
            foreach (var c in projectConnections) Add(c);
        }
        return map;
    }

    private static void CollectLocalVariables(DtsxExecutable exec, HashSet<string> localVars)
    {
        foreach (var v in exec.Variables)
        {
            localVars.Add($"{v.Namespace}::{v.ObjectName}");
        }
        foreach (var child in exec.Executables)
        {
            CollectLocalVariables(child, localVars);
        }
        foreach (var eh in exec.EventHandlers)
        {
            foreach (var v in eh.Variables)
            {
                localVars.Add($"{v.Namespace}::{v.ObjectName}");
            }
            foreach (var child in eh.Executables)
            {
                CollectLocalVariables(child, localVars);
            }
        }
    }

    private static void DiscoverSlotsFromExecutable(
        DtsxExecutable exec,
        Dictionary<string, ConnectionManagerDocument> connIndex,
        HashSet<string> localVars,
        BlueprintSlots slots,
        HashSet<string> seenConnSlots,
        HashSet<string> seenParamSlots,
        HashSet<string> seenVarSlots,
        VariaLayoutSidecar? sidecar,
        string? solutionRoot,
        List<BlueprintScriptRef> scripts,
        Dictionary<string, string> embeddedScriptFiles)
    {
        foreach (var pe in exec.PropertyExpressions)
        {
            DiscoverParamAndVarRefs(pe.Expression, localVars, slots, seenParamSlots, seenVarSlots);
        }
        foreach (var v in exec.Variables)
        {
            DiscoverParamAndVarRefs(v.Expression, localVars, slots, seenParamSlots, seenVarSlots);
        }

        if (exec.RawObjectData is not null)
        {
            foreach (var el in exec.RawObjectData.DescendantsAndSelf())
            {
                foreach (var attr in el.Attributes())
                {
                    if (attr.Name.LocalName.Equals("Connection", StringComparison.OrdinalIgnoreCase)
                        || attr.Name.LocalName.Equals("ConnectionManagerID", StringComparison.OrdinalIgnoreCase)
                        || attr.Name.LocalName.Equals("ConnectionName", StringComparison.OrdinalIgnoreCase))
                    {
                        RegisterConnectionSlot(attr.Value, null, connIndex, slots, seenConnSlots);
                    }
                    else if (attr.Name.LocalName.Equals("DtsVariableName", StringComparison.OrdinalIgnoreCase)
                        || attr.Name.LocalName.Equals("ReadOnlyVariables", StringComparison.OrdinalIgnoreCase)
                        || attr.Name.LocalName.Equals("ReadWriteVariables", StringComparison.OrdinalIgnoreCase))
                    {
                        foreach (var item in SsisScriptManifestSerializer.ParseVariableCsv(attr.Value))
                        {
                            DiscoverParamAndVarRefs(item, localVars, slots, seenParamSlots, seenVarSlots);
                        }
                    }
                    else
                    {
                        DiscoverParamAndVarRefs(attr.Value, localVars, slots, seenParamSlots, seenVarSlots);
                    }
                }
            }
        }

        // Script Task detection
        if (ScriptTaskProjectCodec.IsScriptTask(exec))
        {
            try
            {
                var st = ScriptTaskProjectCodec.Read(exec);
                foreach (var v in st.ReadOnlyVariables.Concat(st.ReadWriteVariables))
                {
                    DiscoverParamAndVarRefs(v, localVars, slots, seenParamSlots, seenVarSlots);
                }
                RecordScriptRef(
                    targetKey: !string.IsNullOrWhiteSpace(exec.RefId) ? exec.RefId : exec.ObjectName,
                    kind: "scriptTask",
                    vstaProjectName: st.ProjectName,
                    dtsId: exec.DtsId,
                    refId: exec.RefId,
                    sidecar: sidecar,
                    solutionRoot: solutionRoot,
                    inlineSources: st.ProjectItems,
                    scripts: scripts,
                    embeddedScriptFiles: embeddedScriptFiles);
            }
            catch (SsisCoreException)
            {
                // Ignore malformed script metadata during slot scan.
            }
        }

        // Nested Data Flow pipeline inside Control Flow container/task
        if (exec.DataFlow is not null)
        {
            foreach (var comp in exec.DataFlow.Components)
            {
                DiscoverSlotsFromDataFlowComponent(
                    comp,
                    connIndex,
                    localVars,
                    slots,
                    seenConnSlots,
                    seenParamSlots,
                    seenVarSlots,
                    sidecar,
                    solutionRoot,
                    scripts,
                    embeddedScriptFiles);
            }
        }

        foreach (var child in exec.Executables)
        {
            DiscoverSlotsFromExecutable(
                child, connIndex, localVars, slots, seenConnSlots, seenParamSlots, seenVarSlots,
                sidecar, solutionRoot, scripts, embeddedScriptFiles);
        }
        foreach (var pc in exec.PrecedenceConstraints)
        {
            DiscoverParamAndVarRefs(pc.Expression, localVars, slots, seenParamSlots, seenVarSlots);
        }
        foreach (var eh in exec.EventHandlers)
        {
            foreach (var pe in eh.PropertyExpressions)
            {
                DiscoverParamAndVarRefs(pe.Expression, localVars, slots, seenParamSlots, seenVarSlots);
            }
            foreach (var child in eh.Executables)
            {
                DiscoverSlotsFromExecutable(
                    child, connIndex, localVars, slots, seenConnSlots, seenParamSlots, seenVarSlots,
                    sidecar, solutionRoot, scripts, embeddedScriptFiles);
            }
            foreach (var pc in eh.PrecedenceConstraints)
            {
                DiscoverParamAndVarRefs(pc.Expression, localVars, slots, seenParamSlots, seenVarSlots);
            }
        }
    }

    private static void DiscoverSlotsFromDataFlowComponent(
        DtsxPipelineComponent comp,
        Dictionary<string, ConnectionManagerDocument> connIndex,
        HashSet<string> localVars,
        BlueprintSlots slots,
        HashSet<string> seenConnSlots,
        HashSet<string> seenParamSlots,
        HashSet<string> seenVarSlots,
        VariaLayoutSidecar? sidecar,
        string? solutionRoot,
        List<BlueprintScriptRef> scripts,
        Dictionary<string, string> embeddedScriptFiles)
    {
        foreach (var conn in comp.Connections)
        {
            RegisterConnectionSlot(conn.ConnectionManagerId, conn.ConnectionManagerRefId, connIndex, slots, seenConnSlots);
        }

        foreach (var prop in comp.Properties)
        {
            DiscoverParamAndVarRefs(prop.Value, localVars, slots, seenParamSlots, seenVarSlots);
            if (prop.Name.Equals("ReadOnlyVariables", StringComparison.OrdinalIgnoreCase)
                || prop.Name.Equals("ReadWriteVariables", StringComparison.OrdinalIgnoreCase))
            {
                foreach (var item in SsisScriptManifestSerializer.ParseVariableCsv(prop.Value))
                {
                    DiscoverParamAndVarRefs(item, localVars, slots, seenParamSlots, seenVarSlots);
                }
            }
        }

        foreach (var output in comp.Outputs)
        {
            foreach (var el in output.UnknownElements)
            {
                DiscoverParamAndVarRefs(el.Value, localVars, slots, seenParamSlots, seenVarSlots);
            }
            foreach (var col in output.OutputColumns)
            {
                foreach (var el in col.UnknownElements)
                {
                    DiscoverParamAndVarRefs(el.Value, localVars, slots, seenParamSlots, seenVarSlots);
                }
            }
        }

        if (ScriptComponentCodec.IsScriptComponent(comp))
        {
            try
            {
                var sc = ScriptComponentCodec.Read(comp);
                foreach (var v in sc.ReadOnlyVariables.Concat(sc.ReadWriteVariables))
                {
                    DiscoverParamAndVarRefs(v, localVars, slots, seenParamSlots, seenVarSlots);
                }
                RecordScriptRef(
                    targetKey: !string.IsNullOrWhiteSpace(comp.RefId) ? comp.RefId : comp.Name,
                    kind: "scriptComponent",
                    vstaProjectName: sc.VstaProjectName,
                    dtsId: comp.Id,
                    refId: comp.RefId,
                    sidecar: sidecar,
                    solutionRoot: solutionRoot,
                    inlineSources: sc.SourceItems,
                    scripts: scripts,
                    embeddedScriptFiles: embeddedScriptFiles);
            }
            catch (SsisCoreException)
            {
                // Ignore malformed script component during slot scan.
            }
        }
    }

    private static void RecordScriptRef(
        string targetKey,
        string kind,
        string vstaProjectName,
        string? dtsId,
        string? refId,
        VariaLayoutSidecar? sidecar,
        string? solutionRoot,
        IReadOnlyList<SsisScriptSourceItem> inlineSources,
        List<BlueprintScriptRef> scripts,
        Dictionary<string, string> embeddedScriptFiles)
    {
        VariaScriptBinding? binding = null;
        if (sidecar is not null)
        {
            foreach (var candidate in new[] { dtsId, refId, vstaProjectName })
            {
                if (!string.IsNullOrWhiteSpace(candidate) && sidecar.Scripts.TryGetValue(candidate, out var found))
                {
                    binding = found;
                    break;
                }
            }
            binding ??= sidecar.Scripts.Values.FirstOrDefault(b =>
                (!string.IsNullOrWhiteSpace(vstaProjectName) && b.ProjectName.Equals(vstaProjectName, StringComparison.OrdinalIgnoreCase))
                || (!string.IsNullOrWhiteSpace(refId) && b.TargetId.Equals(refId, StringComparison.OrdinalIgnoreCase))
                || (!string.IsNullOrWhiteSpace(dtsId) && b.TargetId.Equals(dtsId, StringComparison.OrdinalIgnoreCase)));
        }

        if (binding is not null
            && (binding.IsLinked == true || VariaLayoutSerializer.IsSharedScriptPath(binding.SourcePath)))
        {
            var normalizedShared = SsisPathGuard.NormalizeRelativeSsisPath(binding.SourcePath);
            scripts.Add(new BlueprintScriptRef(
                TargetKey: targetKey,
                Kind: kind,
                SharedSourcePath: normalizedShared,
                EmbeddedFolder: null,
                OriginalVstaProjectName: vstaProjectName,
                Tier: binding.Tier));
            return;
        }

        // Embedded script: capture source files from external local folder (if present) or inline script items.
        var embeddedFolder = $"scripts/script_{scripts.Count + 1}";
        var tier = binding?.Tier ?? "tierA";
        var copiedAny = false;

        if (binding is not null && !string.IsNullOrWhiteSpace(solutionRoot) && !string.IsNullOrWhiteSpace(binding.SourcePath))
        {
            try
            {
                var (manifest, sources) = ExternalizedScriptStore.ReadExternalFolder(solutionRoot, binding.SourcePath);
                tier = manifest.Tier;
                foreach (var src in sources)
                {
                    if (src.RelativePath.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase)) continue;
                    embeddedScriptFiles[$"{embeddedFolder}/{src.RelativePath}"] = src.Content;
                    copiedAny = true;
                }
            }
            catch (Exception ex) when (ex is SsisCoreException or IOException or UnauthorizedAccessException)
            {
                // Fall back to inline sources below.
            }
        }

        if (!copiedAny)
        {
            foreach (var src in inlineSources)
            {
                var rel = SsisPathGuard.NormalizeRelativeSsisPath(src.RelativePath);
                if (rel.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase)) continue;
                embeddedScriptFiles[$"{embeddedFolder}/{rel}"] = src.Content;
            }
        }

        scripts.Add(new BlueprintScriptRef(
            TargetKey: targetKey,
            Kind: kind,
            SharedSourcePath: null,
            EmbeddedFolder: embeddedFolder,
            OriginalVstaProjectName: vstaProjectName,
            Tier: tier));
    }

    private static void RegisterConnectionSlot(
        string? connId,
        string? connRefId,
        Dictionary<string, ConnectionManagerDocument> connIndex,
        BlueprintSlots slots,
        HashSet<string> seenConnSlots)
    {
        if (string.IsNullOrWhiteSpace(connId) && string.IsNullOrWhiteSpace(connRefId))
        {
            return;
        }

        ConnectionManagerDocument? matched = null;
        if (!string.IsNullOrWhiteSpace(connId) && connIndex.TryGetValue(connId.Trim(), out var byId))
        {
            matched = byId;
        }
        else if (!string.IsNullOrWhiteSpace(connRefId) && connIndex.TryGetValue(connRefId.Trim(), out var byRef))
        {
            matched = byRef;
        }

        var slotName = matched?.ObjectName
            ?? ExtractConnectionNameFromRefId(connRefId)
            ?? connId?.Trim()
            ?? "Connection";

        var dedupeKey = matched?.DtsId ?? connId?.Trim() ?? connRefId?.Trim() ?? slotName;
        if (!seenConnSlots.Add(dedupeKey))
        {
            return;
        }

        slots.Connections.Add(new BlueprintConnectionSlot(
            Name: slotName,
            OriginalId: matched?.DtsId ?? connId?.Trim(),
            OriginalRefId: matched?.RefId ?? connRefId?.Trim(),
            CreationName: matched?.CreationName,
            Required: true,
            Description: matched?.Description));
    }

    private static string? ExtractConnectionNameFromRefId(string? refId)
    {
        if (string.IsNullOrWhiteSpace(refId)) return null;
        var open = refId.IndexOf('[');
        var close = refId.LastIndexOf(']');
        if (open >= 0 && close > open + 1)
        {
            return refId[(open + 1)..close];
        }
        return null;
    }

    private static void DiscoverParamAndVarRefs(
        string? text,
        HashSet<string> localVars,
        BlueprintSlots slots,
        HashSet<string> seenParamSlots,
        HashSet<string> seenVarSlots)
    {
        if (string.IsNullOrWhiteSpace(text)) return;
        foreach (Match m in ParamOrVarRefRegex().Matches(text))
        {
            var ns = m.Groups[1].Success ? m.Groups[1].Value : m.Groups[3].Value;
            var name = m.Groups[2].Success ? m.Groups[2].Value : m.Groups[4].Value;
            var fullRef = $"{ns}::{name}";

            if (ns.Equals("$Project", StringComparison.OrdinalIgnoreCase)
                || ns.Equals("$Package", StringComparison.OrdinalIgnoreCase))
            {
                if (seenParamSlots.Add(fullRef))
                {
                    slots.Parameters.Add(new BlueprintParameterSlot(
                        Name: name,
                        OriginalRef: fullRef,
                        Required: true));
                }
            }
            else if (ns.Equals("User", StringComparison.OrdinalIgnoreCase) && !localVars.Contains(fullRef))
            {
                if (seenVarSlots.Add(fullRef))
                {
                    slots.Variables.Add(new BlueprintVariableSlot(
                        Name: name,
                        OriginalRef: fullRef,
                        Required: false));
                }
            }
        }
    }

    /// <summary>
    /// Ensures every parameter slot has a unique <see cref="BlueprintParameterSlot.Name"/> even when a blueprint
    /// references both <c>$Project::X</c> and <c>$Package::X</c> (disambiguated using <c>OriginalRef</c>).
    /// </summary>
    private static void DisambiguateParameterSlotNames(BlueprintSlots slots)
    {
        if (slots.Parameters.Count <= 1) return;
        var counts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        foreach (var slot in slots.Parameters)
        {
            counts[slot.Name] = counts.GetValueOrDefault(slot.Name) + 1;
        }

        var used = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < slots.Parameters.Count; i++)
        {
            var slot = slots.Parameters[i];
            var candidate = counts.GetValueOrDefault(slot.Name) > 1 && !string.IsNullOrWhiteSpace(slot.OriginalRef)
                ? slot.OriginalRef.Trim()
                : slot.Name;
            var unique = candidate;
            var suffix = 2;
            while (!used.Add(unique))
            {
                unique = $"{candidate} {suffix++}";
            }
            if (!unique.Equals(slot.Name, StringComparison.Ordinal))
            {
                slots.Parameters[i] = slot with { Name = unique };
            }
        }
    }

    private static BlueprintLayoutDocument BuildNormalizedControlFlowLayout(
        List<DtsxExecutable> execs,
        VariaLayoutSidecar? sidecar)
    {
        var layout = new BlueprintLayoutDocument();
        if (sidecar is null) return layout;

        var raw = new List<(string Key, VariaNodeGeometry Geom)>();
        void Collect(IEnumerable<DtsxExecutable> list)
        {
            foreach (var e in list)
            {
                VariaNodeGeometry? geom = null;
                if (!string.IsNullOrWhiteSpace(e.RefId) && sidecar.ControlFlow.Nodes.TryGetValue(e.RefId, out var g1)) geom = g1;
                else if (!string.IsNullOrWhiteSpace(e.DtsId) && sidecar.ControlFlow.Nodes.TryGetValue(e.DtsId, out var g2)) geom = g2;
                if (geom is not null)
                {
                    var key = !string.IsNullOrWhiteSpace(e.RefId) ? e.RefId : e.ObjectName;
                    raw.Add((key, geom));
                }
                if (e.Executables.Count > 0) Collect(e.Executables);
            }
        }
        Collect(execs);

        if (raw.Count == 0) return layout;
        var minX = raw.Min(r => r.Geom.X);
        var minY = raw.Min(r => r.Geom.Y);
        foreach (var (key, geom) in raw)
        {
            layout.Nodes[key] = geom with { X = Math.Round(geom.X - minX, 2), Y = Math.Round(geom.Y - minY, 2) };
        }
        return layout;
    }

    private static BlueprintLayoutDocument BuildNormalizedDataFlowLayout(
        List<DtsxPipelineComponent> components,
        DtsxExecutable dataFlowTask,
        VariaLayoutSidecar? sidecar)
    {
        var layout = new BlueprintLayoutDocument();
        if (sidecar is null) return layout;

        VariaCanvasLayout? dfLayout = null;
        if (!string.IsNullOrWhiteSpace(dataFlowTask.RefId) && sidecar.DataFlows.TryGetValue(dataFlowTask.RefId, out var l1)) dfLayout = l1;
        else if (!string.IsNullOrWhiteSpace(dataFlowTask.DtsId) && sidecar.DataFlows.TryGetValue(dataFlowTask.DtsId, out var l2)) dfLayout = l2;
        if (dfLayout is null) return layout;

        var raw = new List<(string Key, VariaNodeGeometry Geom)>();
        foreach (var comp in components)
        {
            VariaNodeGeometry? geom = null;
            if (!string.IsNullOrWhiteSpace(comp.RefId) && dfLayout.Nodes.TryGetValue(comp.RefId, out var g1)) geom = g1;
            else if (!string.IsNullOrWhiteSpace(comp.Id) && dfLayout.Nodes.TryGetValue(comp.Id, out var g2)) geom = g2;
            if (geom is not null)
            {
                var key = !string.IsNullOrWhiteSpace(comp.RefId) ? comp.RefId : comp.Name;
                raw.Add((key, geom));
            }
        }

        if (raw.Count == 0) return layout;
        var minX = raw.Min(r => r.Geom.X);
        var minY = raw.Min(r => r.Geom.Y);
        foreach (var (key, geom) in raw)
        {
            layout.Nodes[key] = geom with { X = Math.Round(geom.X - minX, 2), Y = Math.Round(geom.Y - minY, 2) };
        }
        return layout;
    }

    private static int CountExecutables(IEnumerable<DtsxExecutable> execs)
    {
        var count = 0;
        foreach (var e in execs)
        {
            count += 1 + CountExecutables(e.Executables);
        }
        return count;
    }

    private static int CountConstraints(IEnumerable<DtsxExecutable> execs, List<DtsxPrecedenceConstraint> topConstraints)
    {
        var count = topConstraints.Count;
        foreach (var e in execs)
        {
            count += CountConstraints(e.Executables, e.PrecedenceConstraints);
        }
        return count;
    }

    private static string MakeUniqueName(string baseName, HashSet<string> used)
    {
        if (used.Add(baseName)) return baseName;
        var i = 2;
        while (!used.Add($"{baseName}_{i}")) i++;
        return $"{baseName}_{i}";
    }
}
