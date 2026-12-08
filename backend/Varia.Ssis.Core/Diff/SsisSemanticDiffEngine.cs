using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Xml.Linq;
using Varia.Ssis.Core.Crypto;

namespace Varia.Ssis.Core.Diff;

public static class SemanticDiffFileKinds
{
    public const string Dtsx = "dtsx";
    public const string Dtproj = "dtproj";
    public const string Params = "params";
    public const string Conmgr = "conmgr";
    public const string Script = "script";

    public static string InferFromPath(string? relativePath)
    {
        if (string.IsNullOrWhiteSpace(relativePath))
        {
            return Script;
        }

        var lower = relativePath.Trim().Replace('\\', '/').ToLowerInvariant();
        if (lower.EndsWith(".dtsx", StringComparison.Ordinal)) return Dtsx;
        if (lower.EndsWith(".dtproj", StringComparison.Ordinal)) return Dtproj;
        if (lower.EndsWith(".params", StringComparison.Ordinal) || lower.EndsWith("/project.params", StringComparison.Ordinal) || lower == "project.params") return Params;
        if (lower.EndsWith(".conmgr", StringComparison.Ordinal)) return Conmgr;
        return Script;
    }

    public static bool IsValid(string? kind) =>
        kind is Dtsx or Dtproj or Params or Conmgr or Script;
}

public static class SemanticDiffChangeKinds
{
    public const string Added = "added";
    public const string Modified = "modified";
    public const string Removed = "removed";
    public const string Unchanged = "unchanged";
}

public sealed record SemanticDiffPropertyChange(
    string Path,
    string Label,
    string ChangeKind,
    string? BeforeValue,
    string? AfterValue,
    string Language,
    bool IsSensitive,
    bool IsCodeLike);

public sealed record SemanticDiffItem(
    string Id,
    string Category,
    string Name,
    string ChangeKind,
    string? ObjectType,
    string? ParentId,
    string? CanvasNodeId,
    string? DataFlowTaskId,
    string? Summary,
    IReadOnlyList<SemanticDiffPropertyChange> Properties);

public sealed record SemanticDiffCanvasNode(
    string Id,
    string Name,
    string Kind,
    string CreationName,
    bool IsContainer,
    string? ParentId,
    bool Disabled,
    string DiffStatus);

public sealed record SemanticDiffCanvasEdge(
    string Id,
    string FromId,
    string ToId,
    string Value,
    string EvalOp,
    string? Expression,
    bool LogicalAnd,
    string DiffStatus);

public sealed record SemanticDiffControlFlowCanvas(
    IReadOnlyList<SemanticDiffCanvasNode> Nodes,
    IReadOnlyList<SemanticDiffCanvasEdge> Edges,
    IReadOnlyDictionary<string, string> Overlays);

public sealed record SemanticDiffDataFlowNode(
    string Id,
    string Name,
    string ComponentClassId,
    string Role,
    string Kind,
    string DisplayLabel,
    int ColumnCount,
    string DiffStatus);

public sealed record SemanticDiffDataFlowEdge(
    string Id,
    string SourceComponentId,
    string TargetComponentId,
    string Name,
    bool IsErrorOutput,
    string DiffStatus);

public sealed record SemanticDiffDataFlowCanvas(
    string TaskId,
    string TaskName,
    IReadOnlyList<SemanticDiffDataFlowNode> Components,
    IReadOnlyList<SemanticDiffDataFlowEdge> Paths,
    IReadOnlyDictionary<string, string> Overlays);

public sealed record SemanticDiffCodeDocument(
    string BeforeText,
    string AfterText,
    string Language,
    int AddedLines,
    int RemovedLines);

public sealed record SemanticDiffResult(
    string FileKind,
    string FileStatus,
    bool HintsLoaded,
    bool WasEncrypted,
    int AddedCount,
    int ModifiedCount,
    int RemovedCount,
    IReadOnlyList<SemanticDiffItem> Items,
    SemanticDiffControlFlowCanvas? ControlFlowCanvas,
    IReadOnlyList<SemanticDiffDataFlowCanvas> DataFlowCanvases,
    SemanticDiffCodeDocument? CodeDocument);

/// <summary>
/// 4-Layer Progressive Semantic SSIS Diff Engine:
/// Layer 1: Universal SSIS Graph &amp; Metadata (Executables, Containers, Precedence Constraints, Data Flow
///          Components/Paths/lineageIds, Variables, Parameters, Connection Managers, .dtproj, PropertyExpressions).
/// Layer 2: Normalized Structural &lt;DTS:ObjectData&gt; &amp; &lt;property&gt; Tree Diff with unconditional
///          redaction of Sensitive="1", state="encrypted", &lt;EncryptedData&gt;, and secret connection-string keys.
/// Layer 3: Read-only smart language detection (googlesql, sql, csharp, powershell, json, xml, plaintext).
/// Layer 4: Optional .varia/component-hints.json (exact/prefix only, additive extraSensitiveProperties).
/// </summary>
public static class SsisSemanticDiffEngine
{
    public const string EncryptedChangedMarker = "[Encrypted value changed]";
    public const string EncryptedUnchangedMarker = "[Encrypted value unchanged]";
    public const string RedactedValueMarker = "[Redacted]";

    private const int MaxObjectDataDepth = 24;
    private const int MaxObjectDataEntries = 1024;
    private const int MaxPropertyValueChars = 256 * 1024;

    private static readonly HashSet<string> SqlLikePropertyNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "SqlStatementSource",
        "SqlCommand",
        "Query",
        "QueryText",
        "CommandText",
        "SelectStatement",
        "OpenRowset",
        "TableOrViewName",
        "DmlStatement",
        "MergeSql",
    };

    private static readonly HashSet<string> JsonLikePropertyNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "SchemaJson",
        "Json",
        "JsonPayload",
        "RequestBody",
        "HeadersJson",
        "ConfigJson",
        "MetadataJson",
        "OptionsJson",
    };

    private static readonly HashSet<string> XmlLikePropertyNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "Xml",
        "ConfigXml",
        "Xslt",
        "SourceXml",
        "MappingXml",
    };

    private static readonly HashSet<string> CSharpLikePropertyNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "Script",
        "SourceCode",
        "CSharpCode",
        "MainScript",
    };

    private static readonly HashSet<string> PowerShellLikePropertyNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "PowerShellScript",
        "PsScript",
        "ScriptText",
    };

    private sealed record NormalizedValue(
        string DisplayValue,
        bool IsSensitive,
        string RawHash,
        string? PropertyNameHint = null);

    public static SemanticDiffResult Compare(
        string fileKind,
        string? beforeContent,
        string? afterContent,
        string? relativePath = null,
        string? password = null,
        ComponentHintsConfig? hints = null,
        ISsisPasswordCrypto? crypto = null,
        SsisXmlLimits? xmlLimits = null)
    {
        var effectiveKind = SemanticDiffFileKinds.IsValid(fileKind)
            ? fileKind
            : SemanticDiffFileKinds.InferFromPath(relativePath);
        var effectiveHints = hints ?? ComponentHintsConfig.Empty;
        var effectiveCrypto = crypto ?? SsisPasswordCrypto.Default;
        var effectiveLimits = xmlLimits ?? SsisXmlLimits.Default;

        var fileStatus = (beforeContent, afterContent) switch
        {
            (null, not null) => SemanticDiffChangeKinds.Added,
            (not null, null) => SemanticDiffChangeKinds.Removed,
            (null, null) => SemanticDiffChangeKinds.Unchanged,
            _ => string.Equals(beforeContent, afterContent, StringComparison.Ordinal)
                ? SemanticDiffChangeKinds.Unchanged
                : SemanticDiffChangeKinds.Modified,
        };

        if (effectiveKind == SemanticDiffFileKinds.Script)
        {
            return DiffScriptFile(beforeContent, afterContent, relativePath, fileStatus, effectiveHints.ConfigLoaded);
        }

        return effectiveKind switch
        {
            SemanticDiffFileKinds.Dtsx => DiffDtsx(beforeContent, afterContent, fileStatus, password, effectiveHints, effectiveCrypto, effectiveLimits),
            SemanticDiffFileKinds.Dtproj => DiffDtproj(beforeContent, afterContent, fileStatus, password, effectiveHints.ConfigLoaded, effectiveCrypto, effectiveLimits),
            SemanticDiffFileKinds.Params => DiffProjectParams(beforeContent, afterContent, fileStatus, password, effectiveHints.ConfigLoaded, effectiveCrypto, effectiveLimits),
            SemanticDiffFileKinds.Conmgr => DiffConnectionManagerFile(beforeContent, afterContent, fileStatus, password, effectiveHints, effectiveCrypto, effectiveLimits),
            _ => DiffScriptFile(beforeContent, afterContent, relativePath, fileStatus, effectiveHints.ConfigLoaded),
        };
    }

    // =========================================================================
    // Script / Non-XML File Diff (.cs, .sql, .json, .ps1, etc.)
    // =========================================================================

    private static SemanticDiffResult DiffScriptFile(
        string? beforeContent,
        string? afterContent,
        string? relativePath,
        string fileStatus,
        bool hintsLoaded)
    {
        var beforeNorm = NormalizeLineEndings(beforeContent ?? string.Empty);
        var afterNorm = NormalizeLineEndings(afterContent ?? string.Empty);
        var language = DetectLanguageForFilePath(relativePath, afterNorm.Length > 0 ? afterNorm : beforeNorm);

        var (addedLines, removedLines) = CountLineDeltas(beforeNorm, afterNorm);
        var changeKind = fileStatus == SemanticDiffChangeKinds.Unchanged && beforeNorm != afterNorm
            ? SemanticDiffChangeKinds.Modified
            : fileStatus;

        var fileName = string.IsNullOrWhiteSpace(relativePath)
            ? "Script"
            : Path.GetFileName(relativePath.Replace('\\', '/'));

        var items = new List<SemanticDiffItem>();
        if (changeKind != SemanticDiffChangeKinds.Unchanged || beforeNorm.Length > 0 || afterNorm.Length > 0)
        {
            var prop = new SemanticDiffPropertyChange(
                Path: "Content",
                Label: "Source Code",
                ChangeKind: changeKind,
                BeforeValue: beforeContent is null ? null : TruncateForDisplay(beforeNorm),
                AfterValue: afterContent is null ? null : TruncateForDisplay(afterNorm),
                Language: language,
                IsSensitive: false,
                IsCodeLike: true);

            items.Add(new SemanticDiffItem(
                Id: "script:file",
                Category: "script",
                Name: fileName,
                ChangeKind: changeKind,
                ObjectType: language,
                ParentId: null,
                CanvasNodeId: null,
                DataFlowTaskId: null,
                Summary: $"+{addedLines} / -{removedLines} lines",
                Properties: [prop]));
        }

        return new SemanticDiffResult(
            FileKind: SemanticDiffFileKinds.Script,
            FileStatus: changeKind,
            HintsLoaded: hintsLoaded,
            WasEncrypted: false,
            AddedCount: changeKind == SemanticDiffChangeKinds.Added ? 1 : 0,
            ModifiedCount: changeKind == SemanticDiffChangeKinds.Modified ? 1 : 0,
            RemovedCount: changeKind == SemanticDiffChangeKinds.Removed ? 1 : 0,
            Items: items,
            ControlFlowCanvas: null,
            DataFlowCanvases: [],
            CodeDocument: new SemanticDiffCodeDocument(
                BeforeText: TruncateForDisplay(beforeNorm),
                AfterText: TruncateForDisplay(afterNorm),
                Language: language,
                AddedLines: addedLines,
                RemovedLines: removedLines));
    }

    // =========================================================================
    // .dtsx 4-Layer Semantic Diff + Canvas Overlays
    // =========================================================================

    private static SemanticDiffResult DiffDtsx(
        string? beforeXml,
        string? afterXml,
        string fileStatus,
        string? password,
        ComponentHintsConfig hints,
        ISsisPasswordCrypto crypto,
        SsisXmlLimits limits)
    {
        var wasEncrypted = false;
        var beforeRoot = ParseDtsxRoot(beforeXml, password, crypto, limits, ref wasEncrypted);
        var afterRoot = ParseDtsxRoot(afterXml, password, crypto, limits, ref wasEncrypted);

        var items = new List<SemanticDiffItem>();

        // 1. Package metadata + Package-level PropertyExpressions
        DiffPackageMetadata(beforeRoot, afterRoot, hints, items);

        // 2. Executables & Containers + Control Flow Canvas Overlay
        var cfCanvas = DiffControlFlow(beforeRoot, afterRoot, hints, items, out var dataFlowCanvases);

        // 3. Event Handlers (package-level and container/executable-level)
        DiffEventHandlers(beforeRoot, afterRoot, hints, items, dataFlowCanvases);

        // 4. Variables (package-level, container/task-scoped, and event-handler-scoped)
        DiffVariables(beforeRoot, afterRoot, items);

        // 5. Package Parameters
        DiffPackageParameters(beforeRoot, afterRoot, items);

        // 6. Package Connection Managers
        DiffPackageConnectionManagers(beforeRoot, afterRoot, hints, items);

        var (added, modified, removed) = CountItemChanges(items);
        var effectiveStatus = fileStatus;
        if (effectiveStatus == SemanticDiffChangeKinds.Modified && added == 0 && modified == 0 && removed == 0)
        {
            effectiveStatus = SemanticDiffChangeKinds.Unchanged;
        }

        return new SemanticDiffResult(
            FileKind: SemanticDiffFileKinds.Dtsx,
            FileStatus: effectiveStatus,
            HintsLoaded: hints.ConfigLoaded,
            WasEncrypted: wasEncrypted,
            AddedCount: added,
            ModifiedCount: modified,
            RemovedCount: removed,
            Items: items,
            ControlFlowCanvas: cfCanvas,
            DataFlowCanvases: dataFlowCanvases,
            CodeDocument: null);
    }

    private static XElement? ParseDtsxRoot(
        string? xml,
        string? password,
        ISsisPasswordCrypto crypto,
        SsisXmlLimits limits,
        ref bool wasEncrypted)
    {
        if (string.IsNullOrWhiteSpace(xml))
        {
            return null;
        }

        var doc = SsisXml.Parse(xml, limits);
        var root = doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .dtsx XML document.");

        if (IsEncryptedDataElement(root))
        {
            wasEncrypted = true;
            if (string.IsNullOrEmpty(password))
            {
                throw new SsisCoreException(
                    "ENCRYPTED_PACKAGE_LOCKED",
                    "This SSIS package is encrypted with EncryptAllWithPassword. Unlock the project to view its semantic diff.");
            }

            try
            {
                var decryptedXml = crypto.DecryptPackageXml(xml, password);
                var decryptedDoc = SsisXml.Parse(decryptedXml, limits);
                return decryptedDoc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Decrypted .dtsx root element was empty.");
            }
            catch (SsisCoreException ex) when (ex.Code == SsisCryptoErrorCodes.InvalidPassword)
            {
                throw new SsisCoreException(
                    "ENCRYPTED_PACKAGE_LOCKED",
                    "The supplied password could not unlock this EncryptAllWithPassword package. Unlock the project to view its semantic diff.",
                    ex);
            }
        }

        if (root.Descendants().Any(IsEncryptedDataElement))
        {
            wasEncrypted = true;
        }

        return root;
    }

    private static void DiffPackageMetadata(
        XElement? beforeRoot,
        XElement? afterRoot,
        ComponentHintsConfig hints,
        List<SemanticDiffItem> items)
    {
        var beforeProps = ExtractPackageMetadataProps(beforeRoot);
        var afterProps = ExtractPackageMetadataProps(afterRoot);
        var changes = DiffNormalizedPropertyMaps(beforeProps, afterProps, "Package", hints);
        if (changes.Count == 0) return;

        var pkgName = GetDtsAttr(afterRoot, "ObjectName") ?? GetDtsAttr(beforeRoot, "ObjectName") ?? "Package";
        var kind = beforeRoot is null
            ? SemanticDiffChangeKinds.Added
            : afterRoot is null
                ? SemanticDiffChangeKinds.Removed
                : SemanticDiffChangeKinds.Modified;

        items.Add(new SemanticDiffItem(
            Id: "package:metadata",
            Category: "package",
            Name: pkgName,
            ChangeKind: kind,
            ObjectType: "Package",
            ParentId: null,
            CanvasNodeId: null,
            DataFlowTaskId: null,
            Summary: $"{changes.Count} {(changes.Count == 1 ? "property" : "properties")} changed",
            Properties: changes));
    }

    private static Dictionary<string, NormalizedValue> ExtractPackageMetadataProps(XElement? root)
    {
        var map = new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase);
        if (root is null) return map;

        foreach (var attrName in new[] { "ObjectName", "Description", "ProtectionLevel", "DelayValidation", "MaxConcurrentExecutables", "PackageFormatVersion", "DisableEventHandlers", "TransactionOption" })
        {
            var val = GetDtsAttr(root, attrName);
            if (val is not null)
            {
                map[attrName] = PlainValue(val, attrName);
            }
        }

        CollectPropertyExpressions(root, map, "Expression.");
        return map;
    }

    private sealed record ExtractedExecutable(
        string MatchKey,
        string NodeId,
        string Name,
        string CreationName,
        string Kind,
        bool IsContainer,
        string? ParentMatchKey,
        string? ParentNodeId,
        bool Disabled,
        XElement Element,
        Dictionary<string, NormalizedValue> Properties);

    private sealed record ExtractedConstraint(
        string MatchKey,
        string EdgeId,
        string FromNodeId,
        string ToNodeId,
        string Value,
        string EvalOp,
        string? Expression,
        bool LogicalAnd,
        bool Disabled,
        string? ParentMatchKey);

    private static SemanticDiffControlFlowCanvas DiffControlFlow(
        XElement? beforeRoot,
        XElement? afterRoot,
        ComponentHintsConfig hints,
        List<SemanticDiffItem> items,
        out List<SemanticDiffDataFlowCanvas> dataFlowCanvases)
    {
        var beforeExecs = new Dictionary<string, ExtractedExecutable>(StringComparer.OrdinalIgnoreCase);
        var afterExecs = new Dictionary<string, ExtractedExecutable>(StringComparer.OrdinalIgnoreCase);
        var beforeOrder = new List<string>();
        var afterOrder = new List<string>();

        if (beforeRoot is not null) CollectExecutables(beforeRoot, null, null, hints, beforeExecs, beforeOrder);
        if (afterRoot is not null) CollectExecutables(afterRoot, null, null, hints, afterExecs, afterOrder);

        var canvasNodes = new List<SemanticDiffCanvasNode>();
        var overlays = new Dictionary<string, string>(StringComparer.Ordinal);
        dataFlowCanvases = [];

        // Map matchKey -> unified canvas NodeId (prefer after NodeId, fall back to before NodeId for removed ghost nodes)
        var unifiedNodeId = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var key in afterOrder)
        {
            unifiedNodeId[key] = afterExecs[key].NodeId;
        }
        foreach (var key in beforeOrder)
        {
            if (!unifiedNodeId.ContainsKey(key))
            {
                unifiedNodeId[key] = beforeExecs[key].NodeId;
            }
        }

        // Compare all executables (preserve after order, then append removed ghost nodes in before order)
        var allKeys = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var k in afterOrder)
        {
            if (seen.Add(k)) allKeys.Add(k);
        }
        foreach (var k in beforeOrder)
        {
            if (seen.Add(k)) allKeys.Add(k);
        }

        foreach (var key in allKeys)
        {
            var hasBefore = beforeExecs.TryGetValue(key, out var bExec);
            var hasAfter = afterExecs.TryGetValue(key, out var aExec);
            var nodeId = unifiedNodeId[key];
            var componentType = (aExec ?? bExec)!.CreationName;
            var displayHint = hints.ResolveDisplayName(componentType);

            if (hasAfter && !hasBefore)
            {
                var props = DiffNormalizedPropertyMaps(new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), aExec!.Properties, componentType, hints);
                var parentId = aExec.ParentMatchKey is not null && unifiedNodeId.TryGetValue(aExec.ParentMatchKey, out var pid) ? pid : null;
                overlays[nodeId] = SemanticDiffChangeKinds.Added;
                canvasNodes.Add(new SemanticDiffCanvasNode(nodeId, aExec.Name, aExec.Kind, aExec.CreationName, aExec.IsContainer, parentId, aExec.Disabled, SemanticDiffChangeKinds.Added));

                items.Add(new SemanticDiffItem(
                    Id: $"exec:{nodeId}",
                    Category: aExec.IsContainer ? "container" : "executable",
                    Name: aExec.Name,
                    ChangeKind: SemanticDiffChangeKinds.Added,
                    ObjectType: displayHint ?? aExec.Kind,
                    ParentId: parentId,
                    CanvasNodeId: nodeId,
                    DataFlowTaskId: aExec.Kind == "DataFlow" ? nodeId : null,
                    Summary: $"Added {displayHint ?? aExec.Kind}",
                    Properties: props));

                if (aExec.Kind == "DataFlow")
                {
                    var dfCanvas = DiffDataFlowPipeline(null, aExec.Element, nodeId, aExec.Name, hints, items);
                    if (dfCanvas is not null) dataFlowCanvases.Add(dfCanvas);
                }
            }
            else if (hasBefore && !hasAfter)
            {
                var props = DiffNormalizedPropertyMaps(bExec!.Properties, new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), componentType, hints);
                var parentId = bExec.ParentMatchKey is not null && unifiedNodeId.TryGetValue(bExec.ParentMatchKey, out var pid) ? pid : null;
                overlays[nodeId] = SemanticDiffChangeKinds.Removed;
                canvasNodes.Add(new SemanticDiffCanvasNode(nodeId, bExec.Name, bExec.Kind, bExec.CreationName, bExec.IsContainer, parentId, bExec.Disabled, SemanticDiffChangeKinds.Removed));

                items.Add(new SemanticDiffItem(
                    Id: $"exec:{nodeId}",
                    Category: bExec.IsContainer ? "container" : "executable",
                    Name: bExec.Name,
                    ChangeKind: SemanticDiffChangeKinds.Removed,
                    ObjectType: displayHint ?? bExec.Kind,
                    ParentId: parentId,
                    CanvasNodeId: nodeId,
                    DataFlowTaskId: bExec.Kind == "DataFlow" ? nodeId : null,
                    Summary: $"Removed {displayHint ?? bExec.Kind}",
                    Properties: props));

                if (bExec.Kind == "DataFlow")
                {
                    var dfCanvas = DiffDataFlowPipeline(bExec.Element, null, nodeId, bExec.Name, hints, items);
                    if (dfCanvas is not null) dataFlowCanvases.Add(dfCanvas);
                }
            }
            else if (hasBefore && hasAfter)
            {
                var props = DiffNormalizedPropertyMaps(bExec!.Properties, aExec!.Properties, componentType, hints);
                var dfItemCountBefore = items.Count;
                SemanticDiffDataFlowCanvas? dfCanvas = null;
                if (aExec.Kind == "DataFlow" || bExec.Kind == "DataFlow")
                {
                    dfCanvas = DiffDataFlowPipeline(bExec.Element, aExec.Element, nodeId, aExec.Name, hints, items);
                    if (dfCanvas is not null) dataFlowCanvases.Add(dfCanvas);
                }

                var hasDfChanges = items.Count > dfItemCountBefore;
                var isModified = props.Count > 0 || hasDfChanges;
                var status = isModified ? SemanticDiffChangeKinds.Modified : SemanticDiffChangeKinds.Unchanged;
                var parentId = aExec.ParentMatchKey is not null && unifiedNodeId.TryGetValue(aExec.ParentMatchKey, out var pid) ? pid : null;

                if (isModified)
                {
                    overlays[nodeId] = SemanticDiffChangeKinds.Modified;
                    var summaryParts = new List<string>();
                    if (props.Count > 0) summaryParts.Add($"{props.Count} {(props.Count == 1 ? "property" : "properties")}");
                    if (hasDfChanges) summaryParts.Add($"{items.Count - dfItemCountBefore} data flow {(items.Count - dfItemCountBefore == 1 ? "change" : "changes")}");

                    items.Add(new SemanticDiffItem(
                        Id: $"exec:{nodeId}",
                        Category: aExec.IsContainer ? "container" : "executable",
                        Name: aExec.Name,
                        ChangeKind: SemanticDiffChangeKinds.Modified,
                        ObjectType: displayHint ?? aExec.Kind,
                        ParentId: parentId,
                        CanvasNodeId: nodeId,
                        DataFlowTaskId: aExec.Kind == "DataFlow" ? nodeId : null,
                        Summary: string.Join(", ", summaryParts),
                        Properties: props));
                }

                canvasNodes.Add(new SemanticDiffCanvasNode(nodeId, aExec.Name, aExec.Kind, aExec.CreationName, aExec.IsContainer, parentId, aExec.Disabled, status));
            }
        }

        // Compare Precedence Constraints across root & containers
        var beforeConstraints = new Dictionary<string, ExtractedConstraint>(StringComparer.OrdinalIgnoreCase);
        var afterConstraints = new Dictionary<string, ExtractedConstraint>(StringComparer.OrdinalIgnoreCase);
        if (beforeRoot is not null) CollectConstraints(beforeRoot, null, beforeExecs, unifiedNodeId, beforeConstraints);
        if (afterRoot is not null) CollectConstraints(afterRoot, null, afterExecs, unifiedNodeId, afterConstraints);

        var canvasEdges = new List<SemanticDiffCanvasEdge>();
        var allEdgeKeys = afterConstraints.Keys.Union(beforeConstraints.Keys, StringComparer.OrdinalIgnoreCase).OrderBy(k => k, StringComparer.OrdinalIgnoreCase);

        foreach (var edgeKey in allEdgeKeys)
        {
            var hasB = beforeConstraints.TryGetValue(edgeKey, out var bEdge);
            var hasA = afterConstraints.TryGetValue(edgeKey, out var aEdge);

            if (hasA && !hasB)
            {
                canvasEdges.Add(new SemanticDiffCanvasEdge(aEdge!.EdgeId, aEdge.FromNodeId, aEdge.ToNodeId, aEdge.Value, aEdge.EvalOp, aEdge.Expression, aEdge.LogicalAnd, SemanticDiffChangeKinds.Added));
                items.Add(new SemanticDiffItem(
                    Id: $"constraint:{aEdge.EdgeId}",
                    Category: "constraint",
                    Name: $"{ResolveNodeName(canvasNodes, aEdge.FromNodeId)} -> {ResolveNodeName(canvasNodes, aEdge.ToNodeId)}",
                    ChangeKind: SemanticDiffChangeKinds.Added,
                    ObjectType: aEdge.Value,
                    ParentId: null,
                    CanvasNodeId: aEdge.FromNodeId,
                    DataFlowTaskId: null,
                    Summary: $"Added {aEdge.Value} constraint ({aEdge.EvalOp})",
                    Properties: BuildConstraintProps(null, aEdge)));
            }
            else if (hasB && !hasA)
            {
                canvasEdges.Add(new SemanticDiffCanvasEdge(bEdge!.EdgeId, bEdge.FromNodeId, bEdge.ToNodeId, bEdge.Value, bEdge.EvalOp, bEdge.Expression, bEdge.LogicalAnd, SemanticDiffChangeKinds.Removed));
                items.Add(new SemanticDiffItem(
                    Id: $"constraint:{bEdge.EdgeId}",
                    Category: "constraint",
                    Name: $"{ResolveNodeName(canvasNodes, bEdge.FromNodeId)} -> {ResolveNodeName(canvasNodes, bEdge.ToNodeId)}",
                    ChangeKind: SemanticDiffChangeKinds.Removed,
                    ObjectType: bEdge.Value,
                    ParentId: null,
                    CanvasNodeId: bEdge.FromNodeId,
                    DataFlowTaskId: null,
                    Summary: $"Removed {bEdge.Value} constraint",
                    Properties: BuildConstraintProps(bEdge, null)));
            }
            else if (hasB && hasA)
            {
                var props = BuildConstraintProps(bEdge, aEdge);
                var status = props.Count > 0 ? SemanticDiffChangeKinds.Modified : SemanticDiffChangeKinds.Unchanged;
                canvasEdges.Add(new SemanticDiffCanvasEdge(aEdge!.EdgeId, aEdge.FromNodeId, aEdge.ToNodeId, aEdge.Value, aEdge.EvalOp, aEdge.Expression, aEdge.LogicalAnd, status));
                if (props.Count > 0)
                {
                    items.Add(new SemanticDiffItem(
                        Id: $"constraint:{aEdge.EdgeId}",
                        Category: "constraint",
                        Name: $"{ResolveNodeName(canvasNodes, aEdge.FromNodeId)} -> {ResolveNodeName(canvasNodes, aEdge.ToNodeId)}",
                        ChangeKind: SemanticDiffChangeKinds.Modified,
                        ObjectType: aEdge.Value,
                        ParentId: null,
                        CanvasNodeId: aEdge.FromNodeId,
                        DataFlowTaskId: null,
                        Summary: $"{props.Count} constraint {(props.Count == 1 ? "property" : "properties")} changed",
                        Properties: props));
                }
            }
        }

        return new SemanticDiffControlFlowCanvas(canvasNodes, canvasEdges, overlays);
    }

    private static void CollectExecutables(
        XElement container,
        string? parentMatchKey,
        string? parentNodeId,
        ComponentHintsConfig hints,
        Dictionary<string, ExtractedExecutable> map,
        List<string> order)
    {
        var execsEl = container.Element(SsisNamespaces.Dts + "Executables") ?? container.Element("Executables");
        if (execsEl is null) return;

        var siblingCounts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        foreach (var el in execsEl.Elements())
        {
            if (!el.Name.LocalName.Equals("Executable", StringComparison.OrdinalIgnoreCase)) continue;

            var dtsId = GetDtsAttr(el, "DTSID");
            var refId = GetDtsAttr(el, "refId");
            var name = GetDtsAttr(el, "ObjectName") ?? "Executable";
            var creationName = GetDtsAttr(el, "CreationName") ?? GetDtsAttr(el, "ExecutableType") ?? "Unknown";
            var execType = GetDtsAttr(el, "ExecutableType");
            var kind = ClassifyExecutableKind(creationName, execType);
            var isContainer = kind is "Sequence" or "ForLoop" or "ForEachLoop";
            var disabled = IsTrueAttr(GetDtsAttr(el, "Disabled"));

            var baseKey = !string.IsNullOrWhiteSpace(dtsId)
                ? $"dtsid:{dtsId.Trim()}"
                : !string.IsNullOrWhiteSpace(refId)
                    ? $"refid:{refId.Trim()}"
                    : $"name:{parentMatchKey ?? "root"}/{name}";

            var matchKey = baseKey;
            if (map.ContainsKey(matchKey))
            {
                siblingCounts.TryGetValue(baseKey, out var n);
                siblingCounts[baseKey] = n + 1;
                matchKey = $"{baseKey}#{n + 1}";
            }

            var nodeId = !string.IsNullOrWhiteSpace(dtsId)
                ? dtsId.Trim()
                : !string.IsNullOrWhiteSpace(refId)
                    ? refId.Trim()
                    : matchKey;

            var props = ExtractExecutableProperties(el, creationName, kind, hints);
            map[matchKey] = new ExtractedExecutable(
                MatchKey: matchKey,
                NodeId: nodeId,
                Name: name,
                CreationName: creationName,
                Kind: kind,
                IsContainer: isContainer,
                ParentMatchKey: parentMatchKey,
                ParentNodeId: parentNodeId,
                Disabled: disabled,
                Element: el,
                Properties: props);
            order.Add(matchKey);

            if (isContainer)
            {
                CollectExecutables(el, matchKey, nodeId, hints, map, order);
            }
        }
    }

    private static Dictionary<string, NormalizedValue> ExtractExecutableProperties(
        XElement el,
        string creationName,
        string kind,
        ComponentHintsConfig hints)
    {
        var map = new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase);
        foreach (var attrName in new[] { "ObjectName", "CreationName", "Description", "Disabled", "DelayValidation", "TransactionOption", "IsolationLevel", "ForceExecutionResult", "FailPackageOnFailure" })
        {
            var val = GetDtsAttr(el, attrName);
            if (val is not null)
            {
                map[attrName] = PlainValue(val, attrName);
            }
        }

        CollectPropertyExpressions(el, map, "Expression.");

        // Layer 2: Walk <DTS:ObjectData> (skip <pipeline> which is handled by Data Flow Layer 1 + Layer 2)
        var objData = el.Element(SsisNamespaces.Dts + "ObjectData") ?? el.Element("ObjectData");
        if (objData is not null && kind != "DataFlow")
        {
            var entryCount = 0;
            WalkObjectDataElement(objData, string.Empty, creationName, hints, map, depth: 0, ref entryCount);
        }

        return map;
    }

    private static void CollectConstraints(
        XElement container,
        string? parentMatchKey,
        Dictionary<string, ExtractedExecutable> execs,
        Dictionary<string, string> unifiedNodeId,
        Dictionary<string, ExtractedConstraint> outMap)
    {
        var pcEl = container.Element(SsisNamespaces.Dts + "PrecedenceConstraints") ?? container.Element("PrecedenceConstraints");
        if (pcEl is not null)
        {
            foreach (var c in pcEl.Elements())
            {
                if (!c.Name.LocalName.Equals("PrecedenceConstraint", StringComparison.OrdinalIgnoreCase)) continue;
                var fromRaw = GetDtsAttr(c, "From") ?? string.Empty;
                var toRaw = GetDtsAttr(c, "To") ?? string.Empty;
                var fromNodeId = ResolveConstraintEndpoint(fromRaw, execs, unifiedNodeId);
                var toNodeId = ResolveConstraintEndpoint(toRaw, execs, unifiedNodeId);
                var dtsId = GetDtsAttr(c, "DTSID");
                var valInt = int.TryParse(GetDtsAttr(c, "Value"), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedVal) ? parsedVal : 0;
                var evalInt = int.TryParse(GetDtsAttr(c, "EvalOp"), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedEval) ? parsedEval : 2;
                var valStr = valInt switch { 1 => "Failure", 2 => "Completion", _ => "Success" };
                var evalStr = evalInt switch { 1 => "Expression", 3 => "ExpressionAndConstraint", 4 => "ExpressionOrConstraint", _ => "Constraint" };
                var expr = GetDtsAttr(c, "Expression");
                var logicalAnd = !string.Equals(GetDtsAttr(c, "LogicalAnd"), "False", StringComparison.OrdinalIgnoreCase);
                var disabled = IsTrueAttr(GetDtsAttr(c, "Disabled"));

                var matchKey = !string.IsNullOrWhiteSpace(dtsId)
                    ? $"dtsid:{dtsId.Trim()}"
                    : $"edge:{parentMatchKey ?? "root"}:{fromNodeId}->{toNodeId}";
                var edgeId = !string.IsNullOrWhiteSpace(dtsId) ? dtsId.Trim() : matchKey;

                outMap[matchKey] = new ExtractedConstraint(matchKey, edgeId, fromNodeId, toNodeId, valStr, evalStr, expr, logicalAnd, disabled, parentMatchKey);
            }
        }

        // Recurse into child containers
        var execsEl = container.Element(SsisNamespaces.Dts + "Executables") ?? container.Element("Executables");
        if (execsEl is null) return;
        foreach (var child in execsEl.Elements())
        {
            if (!child.Name.LocalName.Equals("Executable", StringComparison.OrdinalIgnoreCase)) continue;
            var dtsId = GetDtsAttr(child, "DTSID");
            var refId = GetDtsAttr(child, "refId");
            var childKey = !string.IsNullOrWhiteSpace(dtsId) ? $"dtsid:{dtsId.Trim()}" : !string.IsNullOrWhiteSpace(refId) ? $"refid:{refId.Trim()}" : null;
            CollectConstraints(child, childKey, execs, unifiedNodeId, outMap);
        }
    }

    private static string ResolveConstraintEndpoint(
        string raw,
        Dictionary<string, ExtractedExecutable> execs,
        Dictionary<string, string> unifiedNodeId)
    {
        if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
        var trimmed = raw.Trim();
        foreach (var pair in execs)
        {
            var e = pair.Value;
            if (string.Equals(e.NodeId, trimmed, StringComparison.OrdinalIgnoreCase)
                || string.Equals(GetDtsAttr(e.Element, "refId"), trimmed, StringComparison.OrdinalIgnoreCase)
                || string.Equals(GetDtsAttr(e.Element, "DTSID"), trimmed, StringComparison.OrdinalIgnoreCase)
                || string.Equals(e.Name, trimmed, StringComparison.OrdinalIgnoreCase))
            {
                return unifiedNodeId.TryGetValue(pair.Key, out var uid) ? uid : e.NodeId;
            }
        }
        return trimmed;
    }

    private static List<SemanticDiffPropertyChange> BuildConstraintProps(ExtractedConstraint? before, ExtractedConstraint? after)
    {
        var changes = new List<SemanticDiffPropertyChange>();
        void CompareField(string name, string? bVal, string? aVal, string lang = SemanticDiffLanguages.PlainText)
        {
            if (string.Equals(bVal, aVal, StringComparison.Ordinal)) return;
            var kind = bVal is null ? SemanticDiffChangeKinds.Added : aVal is null ? SemanticDiffChangeKinds.Removed : SemanticDiffChangeKinds.Modified;
            changes.Add(new SemanticDiffPropertyChange(name, name, kind, bVal, aVal, lang, false, lang != SemanticDiffLanguages.PlainText));
        }

        CompareField("Value", before?.Value, after?.Value);
        CompareField("EvalOp", before?.EvalOp, after?.EvalOp);
        CompareField("Expression", before?.Expression, after?.Expression);
        CompareField("LogicalAnd", before?.LogicalAnd.ToString(), after?.LogicalAnd.ToString());
        CompareField("Disabled", before?.Disabled.ToString(), after?.Disabled.ToString());
        return changes;
    }

    // =========================================================================
    // Data Flow Pipeline Diff (Components, Paths, Columns/lineageIds, Properties)
    // =========================================================================

    private sealed record ExtractedDfComponent(
        string MatchKey,
        string Id,
        string Name,
        string ComponentClassId,
        string Role,
        string Kind,
        string DisplayLabel,
        int ColumnCount,
        Dictionary<string, NormalizedValue> Properties);

    private sealed record ExtractedDfPath(
        string MatchKey,
        string Id,
        string Name,
        string StartId,
        string EndId,
        string SourceComponentId,
        string TargetComponentId,
        bool IsErrorOutput);

    private static SemanticDiffDataFlowCanvas? DiffDataFlowPipeline(
        XElement? beforeTaskEl,
        XElement? afterTaskEl,
        string taskId,
        string taskName,
        ComponentHintsConfig hints,
        List<SemanticDiffItem> items)
    {
        var beforePipeline = FindPipelineElement(beforeTaskEl);
        var afterPipeline = FindPipelineElement(afterTaskEl);
        if (beforePipeline is null && afterPipeline is null) return null;

        var beforeComps = ExtractDataFlowComponents(beforePipeline, hints, out var beforeOrder);
        var afterComps = ExtractDataFlowComponents(afterPipeline, hints, out var afterOrder);

        var unifiedCompId = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var k in afterOrder) unifiedCompId[k] = afterComps[k].Id;
        foreach (var k in beforeOrder)
        {
            if (!unifiedCompId.ContainsKey(k)) unifiedCompId[k] = beforeComps[k].Id;
        }

        var dfNodes = new List<SemanticDiffDataFlowNode>();
        var overlays = new Dictionary<string, string>(StringComparer.Ordinal);

        var allCompKeys = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var k in afterOrder) if (seen.Add(k)) allCompKeys.Add(k);
        foreach (var k in beforeOrder) if (seen.Add(k)) allCompKeys.Add(k);

        foreach (var key in allCompKeys)
        {
            var hasB = beforeComps.TryGetValue(key, out var bComp);
            var hasA = afterComps.TryGetValue(key, out var aComp);
            var compId = unifiedCompId[key];
            var compType = (aComp ?? bComp)!.ComponentClassId;
            var displayHint = hints.ResolveDisplayName(compType);

            if (hasA && !hasB)
            {
                var props = DiffNormalizedPropertyMaps(new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), aComp!.Properties, compType, hints);
                overlays[compId] = SemanticDiffChangeKinds.Added;
                dfNodes.Add(new SemanticDiffDataFlowNode(compId, aComp.Name, aComp.ComponentClassId, aComp.Role, aComp.Kind, displayHint ?? aComp.DisplayLabel, aComp.ColumnCount, SemanticDiffChangeKinds.Added));
                items.Add(new SemanticDiffItem(
                    Id: $"dfcomp:{taskId}:{compId}",
                    Category: "dataFlowComponent",
                    Name: $"{taskName} / {aComp.Name}",
                    ChangeKind: SemanticDiffChangeKinds.Added,
                    ObjectType: displayHint ?? aComp.DisplayLabel,
                    ParentId: taskId,
                    CanvasNodeId: compId,
                    DataFlowTaskId: taskId,
                    Summary: $"Added {displayHint ?? aComp.DisplayLabel}",
                    Properties: props));
            }
            else if (hasB && !hasA)
            {
                var props = DiffNormalizedPropertyMaps(bComp!.Properties, new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), compType, hints);
                overlays[compId] = SemanticDiffChangeKinds.Removed;
                dfNodes.Add(new SemanticDiffDataFlowNode(compId, bComp.Name, bComp.ComponentClassId, bComp.Role, bComp.Kind, displayHint ?? bComp.DisplayLabel, bComp.ColumnCount, SemanticDiffChangeKinds.Removed));
                items.Add(new SemanticDiffItem(
                    Id: $"dfcomp:{taskId}:{compId}",
                    Category: "dataFlowComponent",
                    Name: $"{taskName} / {bComp.Name}",
                    ChangeKind: SemanticDiffChangeKinds.Removed,
                    ObjectType: displayHint ?? bComp.DisplayLabel,
                    ParentId: taskId,
                    CanvasNodeId: compId,
                    DataFlowTaskId: taskId,
                    Summary: $"Removed {displayHint ?? bComp.DisplayLabel}",
                    Properties: props));
            }
            else if (hasB && hasA)
            {
                var props = DiffNormalizedPropertyMaps(bComp!.Properties, aComp!.Properties, compType, hints);
                var status = props.Count > 0 ? SemanticDiffChangeKinds.Modified : SemanticDiffChangeKinds.Unchanged;
                if (props.Count > 0)
                {
                    overlays[compId] = SemanticDiffChangeKinds.Modified;
                    items.Add(new SemanticDiffItem(
                        Id: $"dfcomp:{taskId}:{compId}",
                        Category: "dataFlowComponent",
                        Name: $"{taskName} / {aComp.Name}",
                        ChangeKind: SemanticDiffChangeKinds.Modified,
                        ObjectType: displayHint ?? aComp.DisplayLabel,
                        ParentId: taskId,
                        CanvasNodeId: compId,
                        DataFlowTaskId: taskId,
                        Summary: $"{props.Count} {(props.Count == 1 ? "property" : "properties")} changed",
                        Properties: props));
                }
                dfNodes.Add(new SemanticDiffDataFlowNode(compId, aComp.Name, aComp.ComponentClassId, aComp.Role, aComp.Kind, displayHint ?? aComp.DisplayLabel, aComp.ColumnCount, status));
            }
        }

        // Data Flow Paths
        var beforePaths = ExtractDataFlowPaths(beforePipeline, beforeComps, unifiedCompId);
        var afterPaths = ExtractDataFlowPaths(afterPipeline, afterComps, unifiedCompId);
        var dfEdges = new List<SemanticDiffDataFlowEdge>();
        var allPathKeys = afterPaths.Keys.Union(beforePaths.Keys, StringComparer.OrdinalIgnoreCase).OrderBy(k => k, StringComparer.OrdinalIgnoreCase);

        foreach (var pathKey in allPathKeys)
        {
            var hasB = beforePaths.TryGetValue(pathKey, out var bPath);
            var hasA = afterPaths.TryGetValue(pathKey, out var aPath);
            if (hasA && !hasB)
            {
                dfEdges.Add(new SemanticDiffDataFlowEdge(aPath!.Id, aPath.SourceComponentId, aPath.TargetComponentId, aPath.Name, aPath.IsErrorOutput, SemanticDiffChangeKinds.Added));
                items.Add(new SemanticDiffItem(
                    Id: $"dfpath:{taskId}:{aPath.Id}",
                    Category: "dataFlowPath",
                    Name: $"{taskName} / {aPath.Name}",
                    ChangeKind: SemanticDiffChangeKinds.Added,
                    ObjectType: aPath.IsErrorOutput ? "Error Path" : "Data Path",
                    ParentId: taskId,
                    CanvasNodeId: aPath.SourceComponentId,
                    DataFlowTaskId: taskId,
                    Summary: $"Added data flow path ({aPath.Name})",
                    Properties: [new SemanticDiffPropertyChange("Path", "Connection", SemanticDiffChangeKinds.Added, null, $"{aPath.StartId} -> {aPath.EndId}", SemanticDiffLanguages.PlainText, false, false)]));
            }
            else if (hasB && !hasA)
            {
                dfEdges.Add(new SemanticDiffDataFlowEdge(bPath!.Id, bPath.SourceComponentId, bPath.TargetComponentId, bPath.Name, bPath.IsErrorOutput, SemanticDiffChangeKinds.Removed));
                items.Add(new SemanticDiffItem(
                    Id: $"dfpath:{taskId}:{bPath.Id}",
                    Category: "dataFlowPath",
                    Name: $"{taskName} / {bPath.Name}",
                    ChangeKind: SemanticDiffChangeKinds.Removed,
                    ObjectType: bPath.IsErrorOutput ? "Error Path" : "Data Path",
                    ParentId: taskId,
                    CanvasNodeId: bPath.SourceComponentId,
                    DataFlowTaskId: taskId,
                    Summary: $"Removed data flow path ({bPath.Name})",
                    Properties: [new SemanticDiffPropertyChange("Path", "Connection", SemanticDiffChangeKinds.Removed, $"{bPath.StartId} -> {bPath.EndId}", null, SemanticDiffLanguages.PlainText, false, false)]));
            }
            else if (hasB && hasA)
            {
                var changed = !string.Equals(bPath!.StartId, aPath!.StartId, StringComparison.OrdinalIgnoreCase)
                    || !string.Equals(bPath.EndId, aPath.EndId, StringComparison.OrdinalIgnoreCase)
                    || !string.Equals(bPath.Name, aPath.Name, StringComparison.Ordinal);
                var status = changed ? SemanticDiffChangeKinds.Modified : SemanticDiffChangeKinds.Unchanged;
                dfEdges.Add(new SemanticDiffDataFlowEdge(aPath.Id, aPath.SourceComponentId, aPath.TargetComponentId, aPath.Name, aPath.IsErrorOutput, status));
                if (changed)
                {
                    items.Add(new SemanticDiffItem(
                        Id: $"dfpath:{taskId}:{aPath.Id}",
                        Category: "dataFlowPath",
                        Name: $"{taskName} / {aPath.Name}",
                        ChangeKind: SemanticDiffChangeKinds.Modified,
                        ObjectType: aPath.IsErrorOutput ? "Error Path" : "Data Path",
                        ParentId: taskId,
                        CanvasNodeId: aPath.SourceComponentId,
                        DataFlowTaskId: taskId,
                        Summary: "Data flow path endpoints changed",
                        Properties: [new SemanticDiffPropertyChange("Path", "Connection", SemanticDiffChangeKinds.Modified, $"{bPath.StartId} -> {bPath.EndId}", $"{aPath.StartId} -> {aPath.EndId}", SemanticDiffLanguages.PlainText, false, false)]));
                }
            }
        }

        return new SemanticDiffDataFlowCanvas(taskId, taskName, dfNodes, dfEdges, overlays);
    }

    private static XElement? FindPipelineElement(XElement? taskEl)
    {
        if (taskEl is null) return null;
        var objData = taskEl.Element(SsisNamespaces.Dts + "ObjectData") ?? taskEl.Element("ObjectData");
        return objData?.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("pipeline", StringComparison.OrdinalIgnoreCase));
    }

    private static Dictionary<string, ExtractedDfComponent> ExtractDataFlowComponents(
        XElement? pipeline,
        ComponentHintsConfig hints,
        out List<string> order)
    {
        var map = new Dictionary<string, ExtractedDfComponent>(StringComparer.OrdinalIgnoreCase);
        order = [];
        if (pipeline is null) return map;

        var compsEl = pipeline.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("components", StringComparison.OrdinalIgnoreCase));
        if (compsEl is null) return map;

        foreach (var comp in compsEl.Elements())
        {
            if (!comp.Name.LocalName.Equals("component", StringComparison.OrdinalIgnoreCase)) continue;
            var refId = (string?)comp.Attribute("refId");
            var rawId = (string?)comp.Attribute("id");
            var name = (string?)comp.Attribute("name") ?? "Component";
            var classId = (string?)comp.Attribute("componentClassID") ?? "Unknown";
            var matchKey = !string.IsNullOrWhiteSpace(refId)
                ? $"refid:{refId.Trim()}"
                : !string.IsNullOrWhiteSpace(rawId)
                    ? $"id:{rawId.Trim()}"
                    : $"name:{name}";
            var id = !string.IsNullOrWhiteSpace(refId) ? refId.Trim() : !string.IsNullOrWhiteSpace(rawId) ? rawId.Trim() : matchKey;

            var (role, kind, displayLabel) = ClassifyDataFlowComponent(classId, comp);
            var props = new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase)
            {
                ["name"] = PlainValue(name, "name"),
                ["componentClassID"] = PlainValue(classId, "componentClassID"),
            };

            if ((string?)comp.Attribute("description") is { Length: > 0 } desc)
            {
                props["description"] = PlainValue(desc, "description");
            }

            // Custom <properties><property name="...">
            var propsContainer = comp.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("properties", StringComparison.OrdinalIgnoreCase));
            if (propsContainer is not null)
            {
                foreach (var propEl in propsContainer.Elements())
                {
                    if (!propEl.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase)) continue;
                    var propName = (string?)propEl.Attribute("name") ?? (string?)propEl.Attribute("id") ?? "Property";
                    var key = $"Property.{propName}";
                    var stateAttr = (string?)propEl.Attribute("state");
                    var isEncryptedState = string.Equals(stateAttr, "encrypted", StringComparison.OrdinalIgnoreCase);
                    var hasEncryptedChild = propEl.Descendants().Any(IsEncryptedDataElement);
                    var isSensitive = isEncryptedState
                        || hasEncryptedChild
                        || IsSensitivePropertyName(propName, classId, hints);

                    var rawValue = propEl.Value;
                    if (isSensitive)
                    {
                        props[key] = SensitiveValue(rawValue, propName);
                    }
                    else
                    {
                        props[key] = MaybeRedactConnectionStringValue(propName, rawValue);
                    }
                }
            }

            // Connections bound to component
            var connsEl = comp.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("connections", StringComparison.OrdinalIgnoreCase));
            if (connsEl is not null)
            {
                foreach (var connEl in connsEl.Elements())
                {
                    if (!connEl.Name.LocalName.Equals("connection", StringComparison.OrdinalIgnoreCase)) continue;
                    var connName = (string?)connEl.Attribute("name") ?? "Connection";
                    var cmRef = (string?)connEl.Attribute("connectionManagerRefId") ?? (string?)connEl.Attribute("connectionManagerID") ?? string.Empty;
                    props[$"Connection.{connName}"] = PlainValue(cmRef, connName);
                }
            }

            // Inputs & InputColumns (lineageId metadata)
            var colCount = 0;
            var inputsEl = comp.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("inputs", StringComparison.OrdinalIgnoreCase));
            if (inputsEl is not null)
            {
                foreach (var inputEl in inputsEl.Elements())
                {
                    var inputName = (string?)inputEl.Attribute("name") ?? "Input";
                    var inColsEl = inputEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("inputColumns", StringComparison.OrdinalIgnoreCase));
                    if (inColsEl is null) continue;
                    foreach (var col in inColsEl.Elements())
                    {
                        colCount++;
                        var colName = (string?)col.Attribute("cachedName") ?? (string?)col.Attribute("name") ?? (string?)col.Attribute("lineageId") ?? "Column";
                        var lineageId = (string?)col.Attribute("lineageId") ?? string.Empty;
                        var summary = FormatColumnMetadata(col, isInput: true);
                        props[$"Input.{inputName}.Column.{colName}[{lineageId}]"] = PlainValue(summary, "ColumnMetadata");
                    }
                }
            }

            // Outputs, Output properties (e.g. Conditional Split branch expressions), & OutputColumns (lineageId metadata + expressions)
            var outputsEl = comp.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("outputs", StringComparison.OrdinalIgnoreCase));
            if (outputsEl is not null)
            {
                foreach (var outputEl in outputsEl.Elements())
                {
                    var outputName = (string?)outputEl.Attribute("name") ?? "Output";

                    // Direct <output><properties> (Conditional Split Expression, FriendlyExpression, EvaluationOrder, IsDefaultOut, etc.)
                    var outPropsEl = outputEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("properties", StringComparison.OrdinalIgnoreCase));
                    if (outPropsEl is not null)
                    {
                        foreach (var op in outPropsEl.Elements())
                        {
                            if (!op.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase)) continue;
                            var opName = (string?)op.Attribute("name");
                            if (string.IsNullOrWhiteSpace(opName)) continue;
                            var isSens = IsSensitiveElement(op) || IsSensitivePropertyName(opName, classId, hints);
                            props[$"Output.{outputName}.{opName}"] = isSens
                                ? SensitiveValue(op.ToString(SaveOptions.DisableFormatting), opName)
                                : MaybeRedactConnectionStringValue(opName, op.Value);
                        }
                    }

                    var outColsEl = outputEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("outputColumns", StringComparison.OrdinalIgnoreCase));
                    if (outColsEl is null) continue;
                    foreach (var col in outColsEl.Elements())
                    {
                        colCount++;
                        var colName = (string?)col.Attribute("name") ?? (string?)col.Attribute("lineageId") ?? "Column";
                        var lineageId = (string?)col.Attribute("lineageId") ?? string.Empty;
                        var summary = FormatColumnMetadata(col, isInput: false);
                        props[$"Output.{outputName}.Column.{colName}[{lineageId}]"] = PlainValue(summary, "ColumnMetadata");

                        // Derived Column / Conditional Split expressions on outputColumn
                        var colProps = col.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("properties", StringComparison.OrdinalIgnoreCase));
                        if (colProps is not null)
                        {
                            foreach (var cp in colProps.Elements())
                            {
                                var cpName = (string?)cp.Attribute("name");
                                if (cpName is "Expression" or "FriendlyExpression")
                                {
                                    props[$"Output.{outputName}.Column.{colName}.{cpName}"] = PlainValue(cp.Value, cpName);
                                }
                            }
                        }
                    }
                }
            }

            map[matchKey] = new ExtractedDfComponent(matchKey, id, name, classId, role, kind, displayLabel, colCount, props);
            order.Add(matchKey);
        }

        return map;
    }

    private static string FormatColumnMetadata(XElement col, bool isInput)
    {
        var parts = new List<string>();
        var dataType = (string?)col.Attribute(isInput ? "cachedDataType" : "dataType");
        var length = (string?)col.Attribute(isInput ? "cachedLength" : "length");
        var precision = (string?)col.Attribute(isInput ? "cachedPrecision" : "precision");
        var scale = (string?)col.Attribute(isInput ? "cachedScale" : "scale");
        var codePage = (string?)col.Attribute(isInput ? "cachedCodePage" : "codePage");
        var lineageId = (string?)col.Attribute("lineageId");
        var extColId = (string?)col.Attribute("externalMetadataColumnId");
        var errDisp = (string?)col.Attribute("errorRowDisposition");
        var truncDisp = (string?)col.Attribute("truncationRowDisposition");

        if (!string.IsNullOrEmpty(dataType)) parts.Add($"type={dataType}");
        if (!string.IsNullOrEmpty(length) && length != "0") parts.Add($"len={length}");
        if (!string.IsNullOrEmpty(precision) && precision != "0") parts.Add($"prec={precision}");
        if (!string.IsNullOrEmpty(scale) && scale != "0") parts.Add($"scale={scale}");
        if (!string.IsNullOrEmpty(codePage) && codePage != "0") parts.Add($"cp={codePage}");
        if (!string.IsNullOrEmpty(lineageId)) parts.Add($"lineageId={lineageId}");
        if (!string.IsNullOrEmpty(extColId) && extColId != "0") parts.Add($"ext={extColId}");
        if (!string.IsNullOrEmpty(errDisp)) parts.Add($"err={errDisp}");
        if (!string.IsNullOrEmpty(truncDisp)) parts.Add($"trunc={truncDisp}");
        return string.Join(", ", parts);
    }

    private static Dictionary<string, ExtractedDfPath> ExtractDataFlowPaths(
        XElement? pipeline,
        Dictionary<string, ExtractedDfComponent> comps,
        Dictionary<string, string> unifiedCompId)
    {
        var map = new Dictionary<string, ExtractedDfPath>(StringComparer.OrdinalIgnoreCase);
        if (pipeline is null) return map;

        // Build lookup from output/input refId or id -> unified component id
        var endpointToCompId = new Dictionary<string, (string CompId, bool IsError)>(StringComparer.OrdinalIgnoreCase);
        var compsEl = pipeline.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("components", StringComparison.OrdinalIgnoreCase));
        if (compsEl is not null)
        {
            foreach (var comp in compsEl.Elements())
            {
                var refId = (string?)comp.Attribute("refId");
                var rawId = (string?)comp.Attribute("id");
                var name = (string?)comp.Attribute("name") ?? "Component";
                var key = !string.IsNullOrWhiteSpace(refId) ? $"refid:{refId.Trim()}" : !string.IsNullOrWhiteSpace(rawId) ? $"id:{rawId.Trim()}" : $"name:{name}";
                var uId = unifiedCompId.TryGetValue(key, out var found) ? found : (refId ?? rawId ?? key);

                foreach (var child in comp.Descendants())
                {
                    if (child.Name.LocalName.Equals("input", StringComparison.OrdinalIgnoreCase)
                        || child.Name.LocalName.Equals("output", StringComparison.OrdinalIgnoreCase))
                    {
                        var isErr = string.Equals((string?)child.Attribute("isErrorOut"), "true", StringComparison.OrdinalIgnoreCase);
                        var epRef = (string?)child.Attribute("refId");
                        var epId = (string?)child.Attribute("id");
                        if (!string.IsNullOrWhiteSpace(epRef)) endpointToCompId[epRef.Trim()] = (uId, isErr);
                        if (!string.IsNullOrWhiteSpace(epId)) endpointToCompId[epId.Trim()] = (uId, isErr);
                    }
                }
            }
        }

        var pathsEl = pipeline.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("paths", StringComparison.OrdinalIgnoreCase));
        if (pathsEl is null) return map;

        foreach (var pathEl in pathsEl.Elements())
        {
            if (!pathEl.Name.LocalName.Equals("path", StringComparison.OrdinalIgnoreCase)) continue;
            var startId = ((string?)pathEl.Attribute("startId") ?? string.Empty).Trim();
            var endId = ((string?)pathEl.Attribute("endId") ?? string.Empty).Trim();
            var name = (string?)pathEl.Attribute("name") ?? "Path";
            var refId = (string?)pathEl.Attribute("refId");
            var rawId = (string?)pathEl.Attribute("id");

            var srcInfo = endpointToCompId.TryGetValue(startId, out var s) ? s : (CompId: InferComponentFromEndpoint(startId, comps, unifiedCompId), IsError: startId.Contains("Error", StringComparison.OrdinalIgnoreCase));
            var dstInfo = endpointToCompId.TryGetValue(endId, out var d) ? d : (CompId: InferComponentFromEndpoint(endId, comps, unifiedCompId), IsError: false);

            var matchKey = !string.IsNullOrWhiteSpace(refId)
                ? $"refid:{refId.Trim()}"
                : $"path:{srcInfo.CompId}->{dstInfo.CompId}:{name}";
            var id = !string.IsNullOrWhiteSpace(refId) ? refId.Trim() : !string.IsNullOrWhiteSpace(rawId) ? rawId.Trim() : matchKey;

            map[matchKey] = new ExtractedDfPath(matchKey, id, name, startId, endId, srcInfo.CompId, dstInfo.CompId, srcInfo.IsError);
        }

        return map;
    }

    private static string InferComponentFromEndpoint(
        string endpoint,
        Dictionary<string, ExtractedDfComponent> comps,
        Dictionary<string, string> unifiedCompId)
    {
        var dot = endpoint.IndexOf(".Outputs[", StringComparison.OrdinalIgnoreCase);
        if (dot < 0) dot = endpoint.IndexOf(".Inputs[", StringComparison.OrdinalIgnoreCase);
        if (dot > 0)
        {
            var prefix = endpoint[..dot];
            var key = $"refid:{prefix}";
            if (unifiedCompId.TryGetValue(key, out var found)) return found;
            return prefix;
        }
        return endpoint;
    }

    private static (string Role, string Kind, string DisplayLabel) ClassifyDataFlowComponent(string classId, XElement comp)
    {
        var lower = classId.ToLowerInvariant();
        if (lower.Contains("oledbsource", StringComparison.Ordinal)) return ("Source", "OleDbSource", "OLE DB Source");
        if (lower.Contains("oledbdestination", StringComparison.Ordinal)) return ("Destination", "OleDbDestination", "OLE DB Destination");
        if (lower.Contains("flatfilesource", StringComparison.Ordinal)) return ("Source", "FlatFileSource", "Flat File Source");
        if (lower.Contains("flatfiledestination", StringComparison.Ordinal)) return ("Destination", "FlatFileDestination", "Flat File Destination");
        if (lower.Contains("derivedcolumn", StringComparison.Ordinal)) return ("Transform", "DerivedColumn", "Derived Column");
        if (lower.Contains("conditionalsplit", StringComparison.Ordinal)) return ("Transform", "ConditionalSplit", "Conditional Split");
        if (lower.Contains("lookup", StringComparison.Ordinal)) return ("Transform", "Lookup", "Lookup");
        if (lower.Contains("multicast", StringComparison.Ordinal)) return ("Transform", "Multicast", "Multicast");
        if (lower.Contains("sort", StringComparison.Ordinal)) return ("Transform", "Sort", "Sort");
        if (lower.Contains("aggregate", StringComparison.Ordinal)) return ("Transform", "Aggregate", "Aggregate");
        if (lower.Contains("dataconvert", StringComparison.Ordinal)) return ("Transform", "DataConversion", "Data Conversion");
        if (lower.Contains("unionall", StringComparison.Ordinal)) return ("Transform", "UnionAll", "Union All");
        if (lower.Contains("mergejoin", StringComparison.Ordinal)) return ("Transform", "MergeJoin", "Merge Join");
        if (lower.Contains("rowcount", StringComparison.Ordinal)) return ("Transform", "RowCount", "Row Count");
        if (lower.Contains("scriptcomponent", StringComparison.Ordinal) || lower.Contains("managedcomponenthost", StringComparison.Ordinal)) return ("Transform", "ScriptComponent", "Script Component");

        var hasInputs = comp.Elements().Any(e => e.Name.LocalName.Equals("inputs", StringComparison.OrdinalIgnoreCase) && e.HasElements);
        var hasOutputs = comp.Elements().Any(e => e.Name.LocalName.Equals("outputs", StringComparison.OrdinalIgnoreCase) && e.HasElements);
        var role = !hasInputs && hasOutputs ? "Source" : hasInputs && !hasOutputs ? "Destination" : "Transform";
        var shortLabel = classId.Contains('.', StringComparison.Ordinal) ? classId[(classId.LastIndexOf('.') + 1)..] : classId;
        return (role, "Other", shortLabel);
    }

    // =========================================================================
    // Variables, Package Parameters, Package Connection Managers
    // =========================================================================

    private static void DiffVariables(XElement? beforeRoot, XElement? afterRoot, List<SemanticDiffItem> items)
    {
        var beforeVars = ExtractVariables(beforeRoot);
        var afterVars = ExtractVariables(afterRoot);
        var allKeys = afterVars.Keys.Union(beforeVars.Keys, StringComparer.OrdinalIgnoreCase).OrderBy(k => k, StringComparer.OrdinalIgnoreCase);

        foreach (var key in allKeys)
        {
            var hasB = beforeVars.TryGetValue(key, out var bProps);
            var hasA = afterVars.TryGetValue(key, out var aProps);

            if (hasA && !hasB)
            {
                var changes = DiffNormalizedPropertyMaps(new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), aProps!, "Variable", ComponentHintsConfig.Empty);
                items.Add(new SemanticDiffItem($"var:{key}", "variable", key, SemanticDiffChangeKinds.Added, "Variable", null, null, null, "Added variable", changes));
            }
            else if (hasB && !hasA)
            {
                var changes = DiffNormalizedPropertyMaps(bProps!, new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), "Variable", ComponentHintsConfig.Empty);
                items.Add(new SemanticDiffItem($"var:{key}", "variable", key, SemanticDiffChangeKinds.Removed, "Variable", null, null, null, "Removed variable", changes));
            }
            else if (hasB && hasA)
            {
                var changes = DiffNormalizedPropertyMaps(bProps!, aProps!, "Variable", ComponentHintsConfig.Empty);
                if (changes.Count > 0)
                {
                    items.Add(new SemanticDiffItem($"var:{key}", "variable", key, SemanticDiffChangeKinds.Modified, "Variable", null, null, null, $"{changes.Count} {(changes.Count == 1 ? "property" : "properties")} changed", changes));
                }
            }
        }
    }

    private sealed record ExtractedEventHandler(
        string MatchKey,
        string DisplayName,
        string ScopeLabel,
        XElement Element,
        Dictionary<string, NormalizedValue> Properties);

    private static void DiffEventHandlers(
        XElement? beforeRoot,
        XElement? afterRoot,
        ComponentHintsConfig hints,
        List<SemanticDiffItem> items,
        List<SemanticDiffDataFlowCanvas> dataFlowCanvases)
    {
        var beforeHandlers = new Dictionary<string, ExtractedEventHandler>(StringComparer.OrdinalIgnoreCase);
        var afterHandlers = new Dictionary<string, ExtractedEventHandler>(StringComparer.OrdinalIgnoreCase);
        var order = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        if (beforeRoot is not null) CollectEventHandlers(beforeRoot, "Package", hints, beforeHandlers, order, seen);
        if (afterRoot is not null) CollectEventHandlers(afterRoot, "Package", hints, afterHandlers, order, seen);

        foreach (var key in order)
        {
            var hasB = beforeHandlers.TryGetValue(key, out var bEh);
            var hasA = afterHandlers.TryGetValue(key, out var aEh);
            var label = (aEh ?? bEh)!.DisplayName;

            if (hasA && !hasB)
            {
                var changes = DiffNormalizedPropertyMaps(new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), aEh!.Properties, "EventHandler", hints);
                items.Add(new SemanticDiffItem($"eh:{key}", "eventHandler", label, SemanticDiffChangeKinds.Added, "Event Handler", null, null, null, $"Added event handler ({aEh.ScopeLabel})", changes));
                DiffControlFlow(null, aEh.Element, hints, items, out var ehDfs);
                dataFlowCanvases.AddRange(ehDfs);
            }
            else if (hasB && !hasA)
            {
                var changes = DiffNormalizedPropertyMaps(bEh!.Properties, new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), "EventHandler", hints);
                items.Add(new SemanticDiffItem($"eh:{key}", "eventHandler", label, SemanticDiffChangeKinds.Removed, "Event Handler", null, null, null, $"Removed event handler ({bEh.ScopeLabel})", changes));
                DiffControlFlow(bEh.Element, null, hints, items, out var ehDfs);
                dataFlowCanvases.AddRange(ehDfs);
            }
            else if (hasB && hasA)
            {
                var changes = DiffNormalizedPropertyMaps(bEh!.Properties, aEh!.Properties, "EventHandler", hints);
                var countBefore = items.Count;
                DiffControlFlow(bEh.Element, aEh.Element, hints, items, out var ehDfs);
                dataFlowCanvases.AddRange(ehDfs);
                var childChanges = items.Count - countBefore;
                if (changes.Count > 0 || childChanges > 0)
                {
                    var summary = changes.Count > 0 && childChanges > 0
                        ? $"{changes.Count} {(changes.Count == 1 ? "property" : "properties")} and {childChanges} nested {(childChanges == 1 ? "item" : "items")} changed"
                        : changes.Count > 0
                            ? $"{changes.Count} {(changes.Count == 1 ? "property" : "properties")} changed"
                            : $"{childChanges} nested {(childChanges == 1 ? "item" : "items")} changed";
                    items.Add(new SemanticDiffItem($"eh:{key}", "eventHandler", label, SemanticDiffChangeKinds.Modified, "Event Handler", null, null, null, summary, changes));
                }
            }
        }
    }

    private static void CollectEventHandlers(
        XElement owner,
        string scopeLabel,
        ComponentHintsConfig hints,
        Dictionary<string, ExtractedEventHandler> map,
        List<string> order,
        HashSet<string> seen)
    {
        var ehContainer = owner.Element(SsisNamespaces.Dts + "EventHandlers") ?? owner.Element("EventHandlers");
        if (ehContainer is not null)
        {
            foreach (var eh in ehContainer.Elements())
            {
                if (!eh.Name.LocalName.Equals("EventHandler", StringComparison.OrdinalIgnoreCase)) continue;
                var eventName = GetDtsAttr(eh, "EventName") ?? GetDtsAttr(eh, "ObjectName") ?? "EventHandler";
                var refId = GetDtsAttr(eh, "refId");
                var dtsId = GetDtsAttr(eh, "DTSID");
                var matchKey = !string.IsNullOrWhiteSpace(refId)
                    ? refId.Trim()
                    : !string.IsNullOrWhiteSpace(dtsId)
                        ? $"{scopeLabel}:{eventName}:{dtsId.Trim()}"
                        : $"{scopeLabel}:{eventName}";
                var displayName = scopeLabel == "Package" ? eventName : $"{scopeLabel} › {eventName}";

                var props = new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase)
                {
                    ["EventName"] = PlainValue(eventName, "EventName"),
                    ["Scope"] = PlainValue(scopeLabel, "Scope"),
                };
                if (GetDtsAttr(eh, "Disabled") is { } disabled) props["Disabled"] = PlainValue(disabled, "Disabled");
                if (GetDtsAttr(eh, "Description") is { } desc) props["Description"] = PlainValue(desc, "Description");
                CollectPropertyExpressions(eh, props, "Expression.");

                map[matchKey] = new ExtractedEventHandler(matchKey, displayName, scopeLabel, eh, props);
                if (seen.Add(matchKey)) order.Add(matchKey);
            }
        }

        var execsEl = owner.Element(SsisNamespaces.Dts + "Executables") ?? owner.Element("Executables");
        if (execsEl is null) return;
        foreach (var child in execsEl.Elements())
        {
            if (!child.Name.LocalName.Equals("Executable", StringComparison.OrdinalIgnoreCase)) continue;
            var childName = GetDtsAttr(child, "ObjectName") ?? GetDtsAttr(child, "refId") ?? "Executable";
            var childScope = scopeLabel == "Package" ? childName : $"{scopeLabel}\\{childName}";
            CollectEventHandlers(child, childScope, hints, map, order, seen);
        }
    }

    private static Dictionary<string, Dictionary<string, NormalizedValue>> ExtractVariables(XElement? root)
    {
        var map = new Dictionary<string, Dictionary<string, NormalizedValue>>(StringComparer.OrdinalIgnoreCase);
        if (root is null) return map;
        CollectVariablesRecursive(root, scopeLabel: null, map);
        return map;
    }

    private static void CollectVariablesRecursive(
        XElement owner,
        string? scopeLabel,
        Dictionary<string, Dictionary<string, NormalizedValue>> map)
    {
        var varsEl = owner.Element(SsisNamespaces.Dts + "Variables") ?? owner.Element("Variables");
        if (varsEl is not null)
        {
            foreach (var v in varsEl.Elements())
            {
                if (!v.Name.LocalName.Equals("Variable", StringComparison.OrdinalIgnoreCase)) continue;
                var ns = GetDtsAttr(v, "Namespace") ?? "User";
                var name = GetDtsAttr(v, "ObjectName") ?? "Variable";
                var fullName = string.IsNullOrEmpty(scopeLabel) ? $"{ns}::{name}" : $"{scopeLabel}::{ns}::{name}";
                var isSensitive = IsSensitiveElement(v);
                var props = new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase)
                {
                    ["Namespace"] = PlainValue(ns, "Namespace"),
                    ["ObjectName"] = PlainValue(name, "ObjectName"),
                };
                if (!string.IsNullOrEmpty(scopeLabel))
                {
                    props["Scope"] = PlainValue(scopeLabel, "Scope");
                }

                if (GetDtsAttr(v, "EvaluateAsExpression") is { } evalExpr) props["EvaluateAsExpression"] = PlainValue(evalExpr, "EvaluateAsExpression");
                if (GetDtsAttr(v, "Expression") is { } expr) props["Expression"] = MaybeRedactConnectionStringValue("Expression", expr);
                if (GetDtsAttr(v, "ReadOnly") is { } ro) props["ReadOnly"] = PlainValue(ro, "ReadOnly");
                if (isSensitive) props["Sensitive"] = PlainValue("True", "Sensitive");

                var valEl = v.Element(SsisNamespaces.Dts + "VariableValue") ?? v.Element("VariableValue");
                if (valEl is not null)
                {
                    if (GetDtsAttr(valEl, "DataType") is { } dt) props["DataType"] = PlainValue(dt, "DataType");
                    var valSensitive = isSensitive || IsSensitiveElement(valEl) || valEl.Descendants().Any(IsEncryptedDataElement);
                    props["Value"] = valSensitive
                        ? SensitiveValue(valEl.ToString(SaveOptions.DisableFormatting), "Value")
                        : MaybeRedactConnectionStringValue(name, valEl.Value);
                }

                map[fullName] = props;
            }
        }

        // Recurse into child executables (Sequence, ForLoop, ForEachLoop, tasks)
        var execsEl = owner.Element(SsisNamespaces.Dts + "Executables") ?? owner.Element("Executables");
        if (execsEl is not null)
        {
            foreach (var child in execsEl.Elements())
            {
                if (!child.Name.LocalName.Equals("Executable", StringComparison.OrdinalIgnoreCase)) continue;
                var childName = GetDtsAttr(child, "ObjectName") ?? GetDtsAttr(child, "refId") ?? "Executable";
                var childScope = string.IsNullOrEmpty(scopeLabel) ? childName : $"{scopeLabel}\\{childName}";
                CollectVariablesRecursive(child, childScope, map);
            }
        }

        // Recurse into event handlers
        var ehEl = owner.Element(SsisNamespaces.Dts + "EventHandlers") ?? owner.Element("EventHandlers");
        if (ehEl is not null)
        {
            foreach (var eh in ehEl.Elements())
            {
                if (!eh.Name.LocalName.Equals("EventHandler", StringComparison.OrdinalIgnoreCase)) continue;
                var eventName = GetDtsAttr(eh, "EventName") ?? GetDtsAttr(eh, "ObjectName") ?? "EventHandler";
                var ehScope = string.IsNullOrEmpty(scopeLabel) ? $"EventHandler[{eventName}]" : $"{scopeLabel}\\EventHandler[{eventName}]";
                CollectVariablesRecursive(eh, ehScope, map);
            }
        }
    }

    private static void DiffPackageParameters(XElement? beforeRoot, XElement? afterRoot, List<SemanticDiffItem> items)
    {
        var beforeParams = ExtractPackageParameters(beforeRoot);
        var afterParams = ExtractPackageParameters(afterRoot);
        var allKeys = afterParams.Keys.Union(beforeParams.Keys, StringComparer.OrdinalIgnoreCase).OrderBy(k => k, StringComparer.OrdinalIgnoreCase);

        foreach (var key in allKeys)
        {
            var hasB = beforeParams.TryGetValue(key, out var bProps);
            var hasA = afterParams.TryGetValue(key, out var aProps);
            if (hasA && !hasB)
            {
                var changes = DiffNormalizedPropertyMaps(new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), aProps!, "PackageParameter", ComponentHintsConfig.Empty);
                items.Add(new SemanticDiffItem($"pkgparam:{key}", "parameter", $"$Package::{key}", SemanticDiffChangeKinds.Added, "Package Parameter", null, null, null, "Added package parameter", changes));
            }
            else if (hasB && !hasA)
            {
                var changes = DiffNormalizedPropertyMaps(bProps!, new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), "PackageParameter", ComponentHintsConfig.Empty);
                items.Add(new SemanticDiffItem($"pkgparam:{key}", "parameter", $"$Package::{key}", SemanticDiffChangeKinds.Removed, "Package Parameter", null, null, null, "Removed package parameter", changes));
            }
            else if (hasB && hasA)
            {
                var changes = DiffNormalizedPropertyMaps(bProps!, aProps!, "PackageParameter", ComponentHintsConfig.Empty);
                if (changes.Count > 0)
                {
                    items.Add(new SemanticDiffItem($"pkgparam:{key}", "parameter", $"$Package::{key}", SemanticDiffChangeKinds.Modified, "Package Parameter", null, null, null, $"{changes.Count} {(changes.Count == 1 ? "property" : "properties")} changed", changes));
                }
            }
        }
    }

    private static Dictionary<string, Dictionary<string, NormalizedValue>> ExtractPackageParameters(XElement? root)
    {
        var map = new Dictionary<string, Dictionary<string, NormalizedValue>>(StringComparer.OrdinalIgnoreCase);
        if (root is null) return map;
        var paramsEl = root.Element(SsisNamespaces.Dts + "PackageParameters") ?? root.Element("PackageParameters");
        if (paramsEl is null) return map;

        foreach (var p in paramsEl.Elements())
        {
            if (!p.Name.LocalName.Equals("PackageParameter", StringComparison.OrdinalIgnoreCase)) continue;
            var name = GetDtsAttr(p, "ObjectName") ?? "Parameter";
            var isSensitive = IsSensitiveElement(p) || p.Descendants().Any(IsEncryptedDataElement);
            var props = new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase)
            {
                ["ObjectName"] = PlainValue(name, "ObjectName"),
            };
            if (GetDtsAttr(p, "DataType") is { } dt) props["DataType"] = PlainValue(dt, "DataType");
            if (GetDtsAttr(p, "Required") is { } req) props["Required"] = PlainValue(req, "Required");
            if (GetDtsAttr(p, "Sensitive") is { } sens) props["Sensitive"] = PlainValue(sens, "Sensitive");
            if (GetDtsAttr(p, "Description") is { } desc) props["Description"] = PlainValue(desc, "Description");

            var propEl = p.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("Property", StringComparison.OrdinalIgnoreCase) && string.Equals(GetDtsAttr(e, "Name"), "ParameterValue", StringComparison.OrdinalIgnoreCase));
            if (propEl is not null)
            {
                var valSensitive = isSensitive || IsSensitiveElement(propEl) || propEl.Descendants().Any(IsEncryptedDataElement);
                props["Value"] = valSensitive
                    ? SensitiveValue(propEl.ToString(SaveOptions.DisableFormatting), "Value")
                    : MaybeRedactConnectionStringValue(name, propEl.Value);
            }
            map[name] = props;
        }
        return map;
    }

    private static void DiffPackageConnectionManagers(
        XElement? beforeRoot,
        XElement? afterRoot,
        ComponentHintsConfig hints,
        List<SemanticDiffItem> items)
    {
        var beforeConns = ExtractPackageConnections(beforeRoot, hints);
        var afterConns = ExtractPackageConnections(afterRoot, hints);
        var allKeys = afterConns.Keys.Union(beforeConns.Keys, StringComparer.OrdinalIgnoreCase).OrderBy(k => k, StringComparer.OrdinalIgnoreCase);

        foreach (var key in allKeys)
        {
            var hasB = beforeConns.TryGetValue(key, out var bProps);
            var hasA = afterConns.TryGetValue(key, out var aProps);
            if (hasA && !hasB)
            {
                var changes = DiffNormalizedPropertyMaps(new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), aProps!, "ConnectionManager", hints);
                items.Add(new SemanticDiffItem($"conn:{key}", "connectionManager", key, SemanticDiffChangeKinds.Added, "Connection Manager", null, null, null, "Added connection manager", changes));
            }
            else if (hasB && !hasA)
            {
                var changes = DiffNormalizedPropertyMaps(bProps!, new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), "ConnectionManager", hints);
                items.Add(new SemanticDiffItem($"conn:{key}", "connectionManager", key, SemanticDiffChangeKinds.Removed, "Connection Manager", null, null, null, "Removed connection manager", changes));
            }
            else if (hasB && hasA)
            {
                var changes = DiffNormalizedPropertyMaps(bProps!, aProps!, "ConnectionManager", hints);
                if (changes.Count > 0)
                {
                    items.Add(new SemanticDiffItem($"conn:{key}", "connectionManager", key, SemanticDiffChangeKinds.Modified, "Connection Manager", null, null, null, $"{changes.Count} {(changes.Count == 1 ? "property" : "properties")} changed", changes));
                }
            }
        }
    }

    private static Dictionary<string, Dictionary<string, NormalizedValue>> ExtractPackageConnections(
        XElement? root,
        ComponentHintsConfig hints)
    {
        var map = new Dictionary<string, Dictionary<string, NormalizedValue>>(StringComparer.OrdinalIgnoreCase);
        if (root is null) return map;
        var connsEl = root.Element(SsisNamespaces.Dts + "ConnectionManagers") ?? root.Element("ConnectionManagers");
        if (connsEl is null) return map;

        foreach (var cm in connsEl.Elements())
        {
            if (!cm.Name.LocalName.Equals("ConnectionManager", StringComparison.OrdinalIgnoreCase)) continue;
            var name = GetDtsAttr(cm, "ObjectName") ?? GetDtsAttr(cm, "DTSID") ?? "ConnectionManager";
            map[name] = ExtractConnectionManagerProps(cm, hints);
        }

        return map;
    }

    private static Dictionary<string, NormalizedValue> ExtractConnectionManagerProps(XElement cm, ComponentHintsConfig hints)
    {
        var creationName = GetDtsAttr(cm, "CreationName") ?? "ConnectionManager";
        var props = new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase)
        {
            ["ObjectName"] = PlainValue(GetDtsAttr(cm, "ObjectName") ?? string.Empty, "ObjectName"),
            ["CreationName"] = PlainValue(creationName, "CreationName"),
        };

        if (GetDtsAttr(cm, "DelayValidation") is { } dv) props["DelayValidation"] = PlainValue(dv, "DelayValidation");
        if (GetDtsAttr(cm, "RetainSameConnection") is { } rsc) props["RetainSameConnection"] = PlainValue(rsc, "RetainSameConnection");
        if (GetDtsAttr(cm, "Description") is { } desc) props["Description"] = PlainValue(desc, "Description");

        CollectPropertyExpressions(cm, props, "Expression.");

        var objData = cm.Element(SsisNamespaces.Dts + "ObjectData") ?? cm.Element("ObjectData");
        if (objData is not null)
        {
            var entryCount = 0;
            WalkObjectDataElement(objData, string.Empty, creationName, hints, props, depth: 0, ref entryCount);
        }

        return props;
    }

    // =========================================================================
    // .dtproj, Project.params, and .conmgr Semantic Diffs
    // =========================================================================

    private static SemanticDiffResult DiffDtproj(
        string? beforeXml,
        string? afterXml,
        string fileStatus,
        string? password,
        bool hintsLoaded,
        ISsisPasswordCrypto crypto,
        SsisXmlLimits limits)
    {
        var wasEncrypted = false;
        var beforeDoc = ParseDtprojRoot(beforeXml, password, crypto, limits, ref wasEncrypted);
        var afterDoc = ParseDtprojRoot(afterXml, password, crypto, limits, ref wasEncrypted);

        var items = new List<SemanticDiffItem>();

        var beforeMeta = ExtractDtprojMetadata(beforeDoc);
        var afterMeta = ExtractDtprojMetadata(afterDoc);
        var metaChanges = DiffNormalizedPropertyMaps(beforeMeta, afterMeta, "Dtproj", ComponentHintsConfig.Empty);
        if (metaChanges.Count > 0)
        {
            var kind = beforeDoc is null ? SemanticDiffChangeKinds.Added : afterDoc is null ? SemanticDiffChangeKinds.Removed : SemanticDiffChangeKinds.Modified;
            items.Add(new SemanticDiffItem("dtproj:settings", "project", "Project Settings", kind, "SSIS Project", null, null, null, $"{metaChanges.Count} {(metaChanges.Count == 1 ? "setting" : "settings")} changed", metaChanges));
        }

        DiffNamedSet(ExtractDtprojNamedItems(beforeDoc, "Package"), ExtractDtprojNamedItems(afterDoc, "Package"), "package", "Package", items);
        DiffNamedSet(ExtractDtprojNamedItems(beforeDoc, "ConnectionManager"), ExtractDtprojNamedItems(afterDoc, "ConnectionManager"), "connectionManager", "Project Connection", items);
        DiffDtprojConfigurations(beforeDoc, afterDoc, items);

        var (added, modified, removed) = CountItemChanges(items);
        var effectiveStatus = fileStatus == SemanticDiffChangeKinds.Modified && added == 0 && modified == 0 && removed == 0
            ? SemanticDiffChangeKinds.Unchanged
            : fileStatus;

        return new SemanticDiffResult(SemanticDiffFileKinds.Dtproj, effectiveStatus, hintsLoaded, wasEncrypted, added, modified, removed, items, null, [], null);
    }

    private static XElement? ParseDtprojRoot(
        string? xml,
        string? password,
        ISsisPasswordCrypto crypto,
        SsisXmlLimits limits,
        ref bool wasEncrypted)
    {
        if (string.IsNullOrWhiteSpace(xml)) return null;
        var root = SsisXml.Parse(xml, limits).Root;
        if (root is null) return null;

        var embeddedSsisProject = FindEmbeddedSsisProject(root);
        var isWholeManifestEncrypted = embeddedSsisProject is not null
            && (IsEncryptedDataElement(embeddedSsisProject) || HasSsisEncryptionAttributes(embeddedSsisProject));
        var hasAnyEncryption = isWholeManifestEncrypted
            || root.DescendantsAndSelf().Any(e => IsEncryptedDataElement(e) || HasSsisEncryptionAttributes(e));

        if (hasAnyEncryption)
        {
            wasEncrypted = true;
            if (isWholeManifestEncrypted && string.IsNullOrEmpty(password))
            {
                throw new SsisCoreException(
                    "ENCRYPTED_PACKAGE_LOCKED",
                    "This .dtproj project manifest is encrypted with EncryptAllWithPassword. Unlock the project to view its semantic diff.");
            }
            if (!string.IsNullOrEmpty(password))
            {
                try
                {
                    var provider = crypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
                    var decryptedXml = provider.DecryptDtprojXml(xml, password.AsSpan());
                    return SsisXml.Parse(decryptedXml, limits).Root ?? root;
                }
                catch (SsisCoreException ex) when (ex.Code == SsisCryptoErrorCodes.InvalidPassword)
                {
                    throw new SsisCoreException(
                        "ENCRYPTED_PACKAGE_LOCKED",
                        "The supplied password could not unlock this encrypted .dtproj project. Unlock the project to view its semantic diff.",
                        ex);
                }
            }
        }

        return root;
    }

    private static XElement? FindEmbeddedSsisProject(XElement root)
    {
        var specific = root.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("DeploymentModelSpecificContent", StringComparison.OrdinalIgnoreCase));
        var manifest = specific?.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("Manifest", StringComparison.OrdinalIgnoreCase));
        return manifest?.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("Project", StringComparison.OrdinalIgnoreCase));
    }

    private static Dictionary<string, NormalizedValue> ExtractDtprojMetadata(XElement? root)
    {
        var map = new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase);
        if (root is null) return map;
        foreach (var el in root.Elements())
        {
            var local = el.Name.LocalName;
            if (local is "DeploymentModel" or "TargetServerVersion" or "ProtectionLevel" or "ProductVersion" or "SchemaVersion" or "ProjectGuid" or "ProjectName" or "DatabaseName" or "ServerName")
            {
                if (!el.HasElements && !string.IsNullOrWhiteSpace(el.Value))
                {
                    map.TryAdd(local, PlainValue(el.Value.Trim(), local));
                }
            }
        }

        // Also capture top-level <SSIS:Project>/<SSIS:Properties>/<SSIS:Property> only (never child packages/parameters)
        var ssisProject = FindEmbeddedSsisProject(root);
        var propsEl = ssisProject?.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("Properties", StringComparison.OrdinalIgnoreCase));
        if (propsEl is not null)
        {
            foreach (var prop in propsEl.Elements().Where(e => e.Name.LocalName.Equals("Property", StringComparison.OrdinalIgnoreCase)))
            {
                var propName = (string?)prop.Attribute(SsisNamespaces.Ssis + "Name") ?? (string?)prop.Attribute("Name");
                if (propName is "Name" or "ProtectionLevel" or "TargetServerVersion" or "Description"
                    && !prop.HasElements
                    && !string.IsNullOrWhiteSpace(prop.Value))
                {
                    map.TryAdd(propName, PlainValue(prop.Value.Trim(), propName));
                }
            }
        }

        return map;
    }

    private static void DiffDtprojConfigurations(
        XElement? beforeRoot,
        XElement? afterRoot,
        List<SemanticDiffItem> items)
    {
        var beforeConfigs = ExtractDtprojConfigurations(beforeRoot);
        var afterConfigs = ExtractDtprojConfigurations(afterRoot);
        var allNames = afterConfigs.Keys.Union(beforeConfigs.Keys, StringComparer.OrdinalIgnoreCase)
            .OrderBy(n => n, StringComparer.OrdinalIgnoreCase);

        foreach (var cfgName in allNames)
        {
            var hasB = beforeConfigs.TryGetValue(cfgName, out var bProps);
            var hasA = afterConfigs.TryGetValue(cfgName, out var aProps);
            if (hasA && !hasB)
            {
                var changes = DiffNormalizedPropertyMaps(new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), aProps!, "Configuration", ComponentHintsConfig.Empty);
                items.Add(new SemanticDiffItem($"configuration:{cfgName}", "configuration", cfgName, SemanticDiffChangeKinds.Added, "Configuration", null, null, null, "Added Configuration", changes));
            }
            else if (hasB && !hasA)
            {
                var changes = DiffNormalizedPropertyMaps(bProps!, new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), "Configuration", ComponentHintsConfig.Empty);
                items.Add(new SemanticDiffItem($"configuration:{cfgName}", "configuration", cfgName, SemanticDiffChangeKinds.Removed, "Configuration", null, null, null, "Removed Configuration", changes));
            }
            else if (hasB && hasA)
            {
                var changes = DiffNormalizedPropertyMaps(bProps!, aProps!, "Configuration", ComponentHintsConfig.Empty);
                if (changes.Count > 0)
                {
                    items.Add(new SemanticDiffItem($"configuration:{cfgName}", "configuration", cfgName, SemanticDiffChangeKinds.Modified, "Configuration", null, null, null, $"{changes.Count} {(changes.Count == 1 ? "option" : "options")} changed", changes));
                }
            }
        }
    }

    private static Dictionary<string, Dictionary<string, NormalizedValue>> ExtractDtprojConfigurations(XElement? root)
    {
        var configs = new Dictionary<string, Dictionary<string, NormalizedValue>>(StringComparer.OrdinalIgnoreCase);
        if (root is null) return configs;

        foreach (var cfgEl in root.Descendants().Where(e => e.Name.LocalName.Equals("Configuration", StringComparison.OrdinalIgnoreCase)))
        {
            var cfgName = cfgEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("Name", StringComparison.OrdinalIgnoreCase))?.Value?.Trim();
            if (string.IsNullOrWhiteSpace(cfgName)) continue;

            var props = new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase)
            {
                ["Name"] = PlainValue(cfgName, "Name"),
            };

            var optionsEl = cfgEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("Options", StringComparison.OrdinalIgnoreCase));
            if (optionsEl is not null)
            {
                var entryCount = 0;
                WalkObjectDataElement(optionsEl, string.Empty, "Configuration", ComponentHintsConfig.Empty, props, depth: 0, ref entryCount);
            }

            configs[cfgName] = props;
        }

        return configs;
    }

    private static HashSet<string> ExtractDtprojNamedItems(XElement? root, string elementLocalName)
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (root is null) return set;
        foreach (var el in root.Descendants())
        {
            if (!el.Name.LocalName.Equals(elementLocalName, StringComparison.OrdinalIgnoreCase)) continue;
            var name = (string?)el.Attribute("Name")
                ?? (string?)el.Attribute(SsisNamespaces.Ssis + "Name")
                ?? el.Elements().FirstOrDefault(c => c.Name.LocalName.Equals("Name", StringComparison.OrdinalIgnoreCase))?.Value;
            if (!string.IsNullOrWhiteSpace(name))
            {
                set.Add(name.Trim());
            }
        }
        return set;
    }

    private static void DiffNamedSet(
        HashSet<string> beforeSet,
        HashSet<string> afterSet,
        string category,
        string objectType,
        List<SemanticDiffItem> items)
    {
        foreach (var name in afterSet.Union(beforeSet, StringComparer.OrdinalIgnoreCase).OrderBy(n => n, StringComparer.OrdinalIgnoreCase))
        {
            var inB = beforeSet.Contains(name);
            var inA = afterSet.Contains(name);
            if (inA && !inB)
            {
                items.Add(new SemanticDiffItem($"{category}:{name}", category, name, SemanticDiffChangeKinds.Added, objectType, null, null, null, $"Added {objectType}",
                    [new SemanticDiffPropertyChange("Name", "Name", SemanticDiffChangeKinds.Added, null, name, SemanticDiffLanguages.PlainText, false, false)]));
            }
            else if (inB && !inA)
            {
                items.Add(new SemanticDiffItem($"{category}:{name}", category, name, SemanticDiffChangeKinds.Removed, objectType, null, null, null, $"Removed {objectType}",
                    [new SemanticDiffPropertyChange("Name", "Name", SemanticDiffChangeKinds.Removed, name, null, SemanticDiffLanguages.PlainText, false, false)]));
            }
        }
    }

    private static SemanticDiffResult DiffProjectParams(
        string? beforeXml,
        string? afterXml,
        string fileStatus,
        string? password,
        bool hintsLoaded,
        ISsisPasswordCrypto crypto,
        SsisXmlLimits limits)
    {
        var wasEncrypted = false;
        var beforeMap = ExtractProjectParamsMap(beforeXml, password, crypto, limits, ref wasEncrypted);
        var afterMap = ExtractProjectParamsMap(afterXml, password, crypto, limits, ref wasEncrypted);

        var items = new List<SemanticDiffItem>();
        foreach (var name in afterMap.Keys.Union(beforeMap.Keys, StringComparer.OrdinalIgnoreCase).OrderBy(k => k, StringComparer.OrdinalIgnoreCase))
        {
            var hasB = beforeMap.TryGetValue(name, out var bProps);
            var hasA = afterMap.TryGetValue(name, out var aProps);
            if (hasA && !hasB)
            {
                var changes = DiffNormalizedPropertyMaps(new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), aProps!, "ProjectParam", ComponentHintsConfig.Empty);
                items.Add(new SemanticDiffItem($"param:{name}", "parameter", $"$Project::{name}", SemanticDiffChangeKinds.Added, "Project Parameter", null, null, null, "Added project parameter", changes));
            }
            else if (hasB && !hasA)
            {
                var changes = DiffNormalizedPropertyMaps(bProps!, new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase), "ProjectParam", ComponentHintsConfig.Empty);
                items.Add(new SemanticDiffItem($"param:{name}", "parameter", $"$Project::{name}", SemanticDiffChangeKinds.Removed, "Project Parameter", null, null, null, "Removed project parameter", changes));
            }
            else if (hasB && hasA)
            {
                var changes = DiffNormalizedPropertyMaps(bProps!, aProps!, "ProjectParam", ComponentHintsConfig.Empty);
                if (changes.Count > 0)
                {
                    items.Add(new SemanticDiffItem($"param:{name}", "parameter", $"$Project::{name}", SemanticDiffChangeKinds.Modified, "Project Parameter", null, null, null, $"{changes.Count} {(changes.Count == 1 ? "property" : "properties")} changed", changes));
                }
            }
        }

        var (added, modified, removed) = CountItemChanges(items);
        var effectiveStatus = fileStatus == SemanticDiffChangeKinds.Modified && added == 0 && modified == 0 && removed == 0
            ? SemanticDiffChangeKinds.Unchanged
            : fileStatus;

        return new SemanticDiffResult(SemanticDiffFileKinds.Params, effectiveStatus, hintsLoaded, wasEncrypted, added, modified, removed, items, null, [], null);
    }

    private static Dictionary<string, Dictionary<string, NormalizedValue>> ExtractProjectParamsMap(
        string? xml,
        string? password,
        ISsisPasswordCrypto crypto,
        SsisXmlLimits limits,
        ref bool wasEncrypted)
    {
        var map = new Dictionary<string, Dictionary<string, NormalizedValue>>(StringComparer.OrdinalIgnoreCase);
        if (string.IsNullOrWhiteSpace(xml)) return map;

        var root = SsisXml.Parse(xml, limits).Root;
        if (root is null) return map;

        if (IsEncryptedDataElement(root) || HasSsisEncryptionAttributes(root))
        {
            wasEncrypted = true;
            if (string.IsNullOrEmpty(password))
            {
                throw new SsisCoreException(
                    "ENCRYPTED_PACKAGE_LOCKED",
                    "Project.params is encrypted with EncryptAllWithPassword. Unlock the project to view its semantic diff.");
            }
            try
            {
                var provider = crypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
                var decryptedXml = provider.DecryptProjectParamsXml(xml, password.AsSpan());
                root = SsisXml.Parse(decryptedXml, limits).Root
                    ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Decrypted Project.params root element was empty.");
            }
            catch (SsisCoreException ex) when (ex.Code == SsisCryptoErrorCodes.InvalidPassword)
            {
                throw new SsisCoreException(
                    "ENCRYPTED_PACKAGE_LOCKED",
                    "The supplied password could not unlock this EncryptAllWithPassword Project.params file. Unlock the project to view its semantic diff.",
                    ex);
            }
        }

        foreach (var paramEl in root.Descendants().Where(e => e.Name.LocalName.Equals("Parameter", StringComparison.OrdinalIgnoreCase)))
        {
            var name = (string?)paramEl.Attribute(SsisNamespaces.Ssis + "Name")
                ?? (string?)paramEl.Attribute("Name")
                ?? "Parameter";
            var propsEl = paramEl.Elements().FirstOrDefault(e => e.Name.LocalName.Equals("Properties", StringComparison.OrdinalIgnoreCase));
            var props = new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase);

            var isSensitive = false;
            XElement? valuePropEl = null;
            if (propsEl is not null)
            {
                foreach (var p in propsEl.Elements().Where(e => e.Name.LocalName.Equals("Property", StringComparison.OrdinalIgnoreCase)))
                {
                    var pName = (string?)p.Attribute(SsisNamespaces.Ssis + "Name") ?? (string?)p.Attribute("Name") ?? string.Empty;
                    if (pName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase))
                    {
                        var sensVal = p.Value.Trim();
                        isSensitive = sensVal is "1" or "-1" || sensVal.Equals("true", StringComparison.OrdinalIgnoreCase);
                        props["Sensitive"] = PlainValue(isSensitive ? "True" : "False", "Sensitive");
                    }
                    else if (pName.Equals("Value", StringComparison.OrdinalIgnoreCase))
                    {
                        valuePropEl = p;
                    }
                    else if (pName.Length > 0 && !pName.Equals("ID", StringComparison.OrdinalIgnoreCase))
                    {
                        props[pName] = PlainValue(p.Value, pName);
                    }
                }
            }

            if (valuePropEl is not null)
            {
                var encryptedChild = valuePropEl.Descendants().Any(IsEncryptedDataElement) || HasSsisEncryptionAttributes(valuePropEl);
                if (encryptedChild) wasEncrypted = true;
                var sensitiveVal = isSensitive || encryptedChild || IsSensitiveElement(valuePropEl);
                props["Value"] = sensitiveVal
                    ? SensitiveValue(valuePropEl.ToString(SaveOptions.DisableFormatting), "Value")
                    : MaybeRedactConnectionStringValue(name, valuePropEl.Value);
            }

            map[name] = props;
        }

        return map;
    }

    private static SemanticDiffResult DiffConnectionManagerFile(
        string? beforeXml,
        string? afterXml,
        string fileStatus,
        string? password,
        ComponentHintsConfig hints,
        ISsisPasswordCrypto crypto,
        SsisXmlLimits limits)
    {
        var wasEncrypted = false;
        var beforeRoot = ParseConmgrRoot(beforeXml, password, crypto, limits, ref wasEncrypted);
        var afterRoot = ParseConmgrRoot(afterXml, password, crypto, limits, ref wasEncrypted);

        var beforeProps = beforeRoot is null ? new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase) : ExtractConnectionManagerProps(beforeRoot, hints);
        var afterProps = afterRoot is null ? new Dictionary<string, NormalizedValue>(StringComparer.OrdinalIgnoreCase) : ExtractConnectionManagerProps(afterRoot, hints);
        var creationName = GetDtsAttr(afterRoot, "CreationName") ?? GetDtsAttr(beforeRoot, "CreationName") ?? "ConnectionManager";
        var name = GetDtsAttr(afterRoot, "ObjectName") ?? GetDtsAttr(beforeRoot, "ObjectName") ?? "Connection Manager";

        var changes = DiffNormalizedPropertyMaps(beforeProps, afterProps, creationName, hints);
        var items = new List<SemanticDiffItem>();
        if (changes.Count > 0)
        {
            var kind = beforeRoot is null ? SemanticDiffChangeKinds.Added : afterRoot is null ? SemanticDiffChangeKinds.Removed : SemanticDiffChangeKinds.Modified;
            items.Add(new SemanticDiffItem($"conmgr:{name}", "connectionManager", name, kind, creationName, null, null, null, $"{changes.Count} {(changes.Count == 1 ? "property" : "properties")} changed", changes));
        }

        var (added, modified, removed) = CountItemChanges(items);
        var effectiveStatus = fileStatus == SemanticDiffChangeKinds.Modified && added == 0 && modified == 0 && removed == 0
            ? SemanticDiffChangeKinds.Unchanged
            : fileStatus;

        return new SemanticDiffResult(SemanticDiffFileKinds.Conmgr, effectiveStatus, hints.ConfigLoaded, wasEncrypted, added, modified, removed, items, null, [], null);
    }

    private static XElement? ParseConmgrRoot(
        string? xml,
        string? password,
        ISsisPasswordCrypto crypto,
        SsisXmlLimits limits,
        ref bool wasEncrypted)
    {
        if (string.IsNullOrWhiteSpace(xml)) return null;
        var root = SsisXml.Parse(xml, limits).Root
            ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .conmgr XML document.");

        if (IsEncryptedDataElement(root) || HasSsisEncryptionAttributes(root))
        {
            wasEncrypted = true;
            if (string.IsNullOrEmpty(password))
            {
                throw new SsisCoreException(
                    "ENCRYPTED_PACKAGE_LOCKED",
                    "This connection manager (.conmgr) is encrypted with EncryptAllWithPassword. Unlock the project to view its semantic diff.");
            }
            try
            {
                var provider = crypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
                var decryptedXml = provider.DecryptConnectionManagerXml(xml, password.AsSpan());
                return SsisXml.Parse(decryptedXml, limits).Root
                    ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Decrypted .conmgr root element was empty.");
            }
            catch (SsisCoreException ex) when (ex.Code == SsisCryptoErrorCodes.InvalidPassword)
            {
                throw new SsisCoreException(
                    "ENCRYPTED_PACKAGE_LOCKED",
                    "The supplied password could not unlock this EncryptAllWithPassword .conmgr file. Unlock the project to view its semantic diff.",
                    ex);
            }
        }

        if (root.Descendants().Any(e => IsEncryptedDataElement(e) || HasSsisEncryptionAttributes(e)))
        {
            wasEncrypted = true;
        }

        return root;
    }

    // =========================================================================
    // Layer 2: Structural <DTS:ObjectData> Walker + Unconditional Redaction
    // =========================================================================

    private static void WalkObjectDataElement(
        XElement element,
        string prefix,
        string componentType,
        ComponentHintsConfig hints,
        Dictionary<string, NormalizedValue> outMap,
        int depth,
        ref int entryCount)
    {
        if (depth > MaxObjectDataDepth || entryCount >= MaxObjectDataEntries)
        {
            return;
        }

        var elementSensitive = IsSensitiveElement(element)
            || IsEncryptedDataElement(element)
            || IsSensitivePropertyName(element.Name.LocalName, componentType, hints);

        if (elementSensitive)
        {
            var key = string.IsNullOrEmpty(prefix) ? element.Name.LocalName : prefix;
            outMap[key] = SensitiveValue(element.ToString(SaveOptions.DisableFormatting), element.Name.LocalName);
            entryCount++;
            return;
        }

        // Attributes on this element
        foreach (var attr in element.Attributes())
        {
            if (entryCount >= MaxObjectDataEntries) break;
            if (attr.IsNamespaceDeclaration) continue;
            var localName = attr.Name.LocalName;
            var key = string.IsNullOrEmpty(prefix) ? localName : $"{prefix}.{localName}";

            if (IsSensitivePropertyName(localName, componentType, hints))
            {
                outMap[key] = SensitiveValue(attr.Value, localName);
            }
            else
            {
                outMap[key] = MaybeRedactConnectionStringValue(localName, attr.Value);
            }
            entryCount++;
        }

        // Direct text content (leaf elements)
        if (!element.HasElements)
        {
            var text = element.Value;
            if (!string.IsNullOrEmpty(text) && !string.IsNullOrEmpty(prefix))
            {
                outMap[prefix] = MaybeRedactConnectionStringValue(element.Name.LocalName, text);
                entryCount++;
            }
            return;
        }

        // Child elements (disambiguate repeated siblings deterministically)
        var childNameCounts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        foreach (var child in element.Elements())
        {
            if (entryCount >= MaxObjectDataEntries) break;
            var childLabel = GetChildSegmentLabel(child, childNameCounts);
            var childPrefix = string.IsNullOrEmpty(prefix) ? childLabel : $"{prefix}.{childLabel}";
            WalkObjectDataElement(child, childPrefix, componentType, hints, outMap, depth + 1, ref entryCount);
        }
    }

    private static string GetChildSegmentLabel(XElement child, Dictionary<string, int> counts)
    {
        var baseName = child.Name.LocalName;
        var named = (string?)child.Attribute("Name")
            ?? (string?)child.Attribute("name")
            ?? GetDtsAttr(child, "ObjectName")
            ?? GetDtsAttr(child, "Name");
        if (!string.IsNullOrWhiteSpace(named))
        {
            baseName = $"{baseName}[{named.Trim()}]";
        }

        counts.TryGetValue(baseName, out var seen);
        counts[baseName] = seen + 1;
        return seen == 0 ? baseName : $"{baseName}[{seen}]";
    }

    private static void CollectPropertyExpressions(
        XElement element,
        Dictionary<string, NormalizedValue> map,
        string prefix)
    {
        foreach (var exprEl in element.Elements())
        {
            if (!exprEl.Name.LocalName.Equals("PropertyExpression", StringComparison.OrdinalIgnoreCase)) continue;
            var propName = GetDtsAttr(exprEl, "Name") ?? "Expression";
            var isSensitive = IsSensitiveElement(exprEl)
                || exprEl.Descendants().Any(IsEncryptedDataElement)
                || ConnectionStringSanitizer.IsSensitivePropertyName(propName);
            map[$"{prefix}{propName}"] = isSensitive
                ? SensitiveValue(exprEl.ToString(SaveOptions.DisableFormatting), propName)
                : MaybeRedactConnectionStringValue(propName, exprEl.Value);
        }
    }

    private static List<SemanticDiffPropertyChange> DiffNormalizedPropertyMaps(
        Dictionary<string, NormalizedValue> beforeMap,
        Dictionary<string, NormalizedValue> afterMap,
        string componentType,
        ComponentHintsConfig hints)
    {
        var changes = new List<SemanticDiffPropertyChange>();
        var allKeys = afterMap.Keys.Union(beforeMap.Keys, StringComparer.OrdinalIgnoreCase).OrderBy(k => k, StringComparer.OrdinalIgnoreCase);

        foreach (var key in allKeys)
        {
            var hasB = beforeMap.TryGetValue(key, out var bVal);
            var hasA = afterMap.TryGetValue(key, out var aVal);
            var propNameHint = aVal?.PropertyNameHint ?? bVal?.PropertyNameHint ?? ExtractLeafPropertyName(key);
            var isSensitive = (bVal?.IsSensitive ?? false) || (aVal?.IsSensitive ?? false) || IsSensitivePropertyName(propNameHint, componentType, hints);

            if (isSensitive)
            {
                if (hasA && !hasB)
                {
                    changes.Add(new SemanticDiffPropertyChange(key, key, SemanticDiffChangeKinds.Added, null, EncryptedChangedMarker, SemanticDiffLanguages.PlainText, true, false));
                }
                else if (hasB && !hasA)
                {
                    changes.Add(new SemanticDiffPropertyChange(key, key, SemanticDiffChangeKinds.Removed, EncryptedChangedMarker, null, SemanticDiffLanguages.PlainText, true, false));
                }
                else if (hasB && hasA)
                {
                    var changed = !string.Equals(bVal!.RawHash, aVal!.RawHash, StringComparison.Ordinal);
                    if (changed)
                    {
                        changes.Add(new SemanticDiffPropertyChange(key, key, SemanticDiffChangeKinds.Modified, EncryptedChangedMarker, EncryptedChangedMarker, SemanticDiffLanguages.PlainText, true, false));
                    }
                }
                continue;
            }

            if (hasA && !hasB)
            {
                var lang = DetectLanguage(componentType, propNameHint, aVal!.DisplayValue, hints);
                changes.Add(new SemanticDiffPropertyChange(
                    key,
                    key,
                    SemanticDiffChangeKinds.Added,
                    null,
                    TruncateForDisplay(aVal.DisplayValue),
                    lang,
                    false,
                    IsCodeLike(lang, aVal.DisplayValue)));
            }
            else if (hasB && !hasA)
            {
                var lang = DetectLanguage(componentType, propNameHint, bVal!.DisplayValue, hints);
                changes.Add(new SemanticDiffPropertyChange(
                    key,
                    key,
                    SemanticDiffChangeKinds.Removed,
                    TruncateForDisplay(bVal.DisplayValue),
                    null,
                    lang,
                    false,
                    IsCodeLike(lang, bVal.DisplayValue)));
            }
            else if (hasB && hasA)
            {
                // Detect secret changes inside redacted connection strings even when display text matches
                var displayChanged = !string.Equals(bVal!.DisplayValue, aVal!.DisplayValue, StringComparison.Ordinal);
                var rawHashChanged = !string.Equals(bVal.RawHash, aVal.RawHash, StringComparison.Ordinal);
                if (!displayChanged && !rawHashChanged)
                {
                    continue;
                }

                if (!displayChanged && rawHashChanged)
                {
                    changes.Add(new SemanticDiffPropertyChange(
                        key,
                        key,
                        SemanticDiffChangeKinds.Modified,
                        $"{bVal.DisplayValue} ({EncryptedChangedMarker})",
                        $"{aVal.DisplayValue} ({EncryptedChangedMarker})",
                        SemanticDiffLanguages.PlainText,
                        true,
                        false));
                }
                else
                {
                    var sample = aVal.DisplayValue.Length >= bVal.DisplayValue.Length ? aVal.DisplayValue : bVal.DisplayValue;
                    var lang = DetectLanguage(componentType, propNameHint, sample, hints);
                    changes.Add(new SemanticDiffPropertyChange(
                        key,
                        key,
                        SemanticDiffChangeKinds.Modified,
                        TruncateForDisplay(bVal.DisplayValue),
                        TruncateForDisplay(aVal.DisplayValue),
                        lang,
                        false,
                        IsCodeLike(lang, bVal.DisplayValue) || IsCodeLike(lang, aVal.DisplayValue)));
                }
            }
        }

        return changes;
    }

    // =========================================================================
    // Layer 3: Smart Read-Only Language Detection
    // =========================================================================

    public static string DetectLanguage(
        string? componentType,
        string? propertyName,
        string? value,
        ComponentHintsConfig? hints = null)
    {
        // 1. Layer 4 explicit propertyLanguages take highest precedence; defaultLanguage only applies to
        //    code-like / query / multi-line values so scalar options (e.g., TimeoutSeconds, WriteDisposition,
        //    UseLegacySql) stay PlainText in the Structured Property Diff Table.
        string? hintDefaultLang = null;
        if (hints is { Rules.Count: > 0 } && !string.IsNullOrWhiteSpace(componentType))
        {
            var trimmedProp = (propertyName ?? string.Empty).Trim();
            foreach (var rule in hints.Rules)
            {
                if (!rule.MatchesComponent(componentType)) continue;
                if (trimmedProp.Length > 0)
                {
                    if (rule.PropertyLanguages.TryGetValue(trimmedProp, out var exactLang))
                    {
                        return exactLang;
                    }
                    foreach (var pair in rule.PropertyLanguages)
                    {
                        if (pair.Key.EndsWith('*') && pair.Key.Length > 1
                            && trimmedProp.StartsWith(pair.Key[..^1], StringComparison.OrdinalIgnoreCase))
                        {
                            return pair.Value;
                        }
                    }
                }
                if (hintDefaultLang is null && !string.IsNullOrEmpty(rule.DefaultLanguage))
                {
                    hintDefaultLang = rule.DefaultLanguage;
                }
            }
        }

        var compLower = (componentType ?? string.Empty).ToLowerInvariant();
        var propName = (propertyName ?? string.Empty).Trim();
        var isBigQueryComp = compLower.Contains("bigquery", StringComparison.Ordinal) || compLower.Contains("googlesql", StringComparison.Ordinal);
        var isSqlComp = compLower.Contains("executesql", StringComparison.Ordinal)
            || compLower.Contains("oledb", StringComparison.Ordinal)
            || compLower.Contains("adonet", StringComparison.Ordinal)
            || compLower.Contains("odbc", StringComparison.Ordinal)
            || compLower.Contains("lookup", StringComparison.Ordinal);

        // 2. Property-name + component-dialect hints (skip boolean/numeric flags like UseLegacySql="False")
        var isScalarFlagValue = !string.IsNullOrWhiteSpace(value)
            && (value.Trim().Equals("true", StringComparison.OrdinalIgnoreCase)
                || value.Trim().Equals("false", StringComparison.OrdinalIgnoreCase)
                || long.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out _));

        if (!isScalarFlagValue && (SqlLikePropertyNames.Contains(propName) || propName.EndsWith("Sql", StringComparison.OrdinalIgnoreCase) || propName.EndsWith("Query", StringComparison.OrdinalIgnoreCase)))
        {
            if (isBigQueryComp || LooksLikeGoogleSql(value) || hintDefaultLang == SemanticDiffLanguages.GoogleSql)
            {
                return SemanticDiffLanguages.GoogleSql;
            }
            return hintDefaultLang ?? SemanticDiffLanguages.Sql;
        }

        if (JsonLikePropertyNames.Contains(propName) || propName.EndsWith("Json", StringComparison.OrdinalIgnoreCase))
        {
            return SemanticDiffLanguages.Json;
        }

        if (XmlLikePropertyNames.Contains(propName) || propName.EndsWith("Xml", StringComparison.OrdinalIgnoreCase))
        {
            return SemanticDiffLanguages.Xml;
        }

        if (CSharpLikePropertyNames.Contains(propName) || (compLower.Contains("script", StringComparison.Ordinal) && propName.Contains("Code", StringComparison.OrdinalIgnoreCase)))
        {
            return SemanticDiffLanguages.CSharp;
        }

        if (PowerShellLikePropertyNames.Contains(propName) || compLower.Contains("powershell", StringComparison.Ordinal))
        {
            return SemanticDiffLanguages.PowerShell;
        }

        // 3. Safe bounded structural sniff (first 4 KiB, zero regex backtracking)
        if (!string.IsNullOrWhiteSpace(value))
        {
            var trimmed = value.Length > 4096 ? value[..4096].Trim() : value.Trim();
            if (trimmed.Length >= 2)
            {
                if ((trimmed[0] == '{' && trimmed[^1] == '}') || (trimmed[0] == '[' && trimmed[^1] == ']'))
                {
                    if (trimmed.Contains(':', StringComparison.Ordinal) || trimmed.StartsWith("[{", StringComparison.Ordinal))
                    {
                        return SemanticDiffLanguages.Json;
                    }
                }

                if (trimmed[0] == '<' && trimmed[^1] == '>' && trimmed.Contains("</", StringComparison.Ordinal))
                {
                    return SemanticDiffLanguages.Xml;
                }

                if (LooksLikeGoogleSql(trimmed))
                {
                    return SemanticDiffLanguages.GoogleSql;
                }

                if (LooksLikeSql(trimmed))
                {
                    return isBigQueryComp || hintDefaultLang == SemanticDiffLanguages.GoogleSql
                        ? SemanticDiffLanguages.GoogleSql
                        : SemanticDiffLanguages.Sql;
                }

                if (LooksLikeCSharp(trimmed))
                {
                    return SemanticDiffLanguages.CSharp;
                }

                if (LooksLikePowerShell(trimmed))
                {
                    return SemanticDiffLanguages.PowerShell;
                }
            }
        }

        var isScalarMetadataProp = propName.Equals("Description", StringComparison.OrdinalIgnoreCase)
            || propName.Equals("ObjectName", StringComparison.OrdinalIgnoreCase)
            || propName.Equals("CreationName", StringComparison.OrdinalIgnoreCase);

        if (!isScalarMetadataProp
            && value is not null
            && (value.Contains('\n', StringComparison.Ordinal)
                || (value.Length > 24 && value.Contains(' ', StringComparison.Ordinal))))
        {
            if (hintDefaultLang is not null)
            {
                return hintDefaultLang;
            }
            if (isBigQueryComp)
            {
                return SemanticDiffLanguages.GoogleSql;
            }
        }

        if (isSqlComp && propName.Equals("Command", StringComparison.OrdinalIgnoreCase))
        {
            return SemanticDiffLanguages.Sql;
        }

        return SemanticDiffLanguages.PlainText;
    }

    private static string DetectLanguageForFilePath(string? relativePath, string sampleContent)
    {
        var ext = string.IsNullOrWhiteSpace(relativePath) ? string.Empty : Path.GetExtension(relativePath).ToLowerInvariant();
        return ext switch
        {
            ".cs" => SemanticDiffLanguages.CSharp,
            ".sql" => LooksLikeGoogleSql(sampleContent) ? SemanticDiffLanguages.GoogleSql : SemanticDiffLanguages.Sql,
            ".bqsql" or ".gsql" => SemanticDiffLanguages.GoogleSql,
            ".ps1" or ".psm1" => SemanticDiffLanguages.PowerShell,
            ".json" => SemanticDiffLanguages.Json,
            ".xml" or ".csproj" or ".config" or ".xsd" or ".xslt" => SemanticDiffLanguages.Xml,
            _ => DetectLanguage(null, null, sampleContent),
        };
    }

    private static bool LooksLikeGoogleSql(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        var sample = value.Length > 4096 ? value[..4096] : value;
        if (sample.Contains("SAFE_CAST(", StringComparison.OrdinalIgnoreCase)
            || sample.Contains("CREATE OR REPLACE TABLE", StringComparison.OrdinalIgnoreCase)
            || sample.Contains("UNNEST(", StringComparison.OrdinalIgnoreCase)
            || sample.Contains("TIMESTAMP_TRUNC(", StringComparison.OrdinalIgnoreCase)
            || sample.Contains("STRUCT<", StringComparison.OrdinalIgnoreCase)
            || sample.Contains("ARRAY<", StringComparison.OrdinalIgnoreCase)
            || sample.Contains("EXPORT DATA OPTIONS", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        // Backtick-qualified BigQuery table path: `project.dataset.table`
        var firstTick = sample.IndexOf('`');
        if (firstTick >= 0)
        {
            var secondTick = sample.IndexOf('`', firstTick + 1);
            if (secondTick > firstTick + 3)
            {
                var inside = sample.AsSpan(firstTick + 1, secondTick - firstTick - 1);
                if (inside.IndexOf('.') > 0 && LooksLikeSql(sample))
                {
                    return true;
                }
            }
        }

        return false;
    }

    private static bool LooksLikeSql(string value)
    {
        var upper = value.Length > 4096 ? value[..4096].ToUpperInvariant() : value.ToUpperInvariant();
        return upper.StartsWith("SELECT ", StringComparison.Ordinal)
            || upper.StartsWith("SELECT\n", StringComparison.Ordinal)
            || upper.StartsWith("WITH ", StringComparison.Ordinal)
            || upper.StartsWith("INSERT ", StringComparison.Ordinal)
            || upper.StartsWith("UPDATE ", StringComparison.Ordinal)
            || upper.StartsWith("DELETE ", StringComparison.Ordinal)
            || upper.StartsWith("MERGE ", StringComparison.Ordinal)
            || upper.StartsWith("EXEC ", StringComparison.Ordinal)
            || upper.StartsWith("EXECUTE ", StringComparison.Ordinal)
            || upper.StartsWith("CREATE ", StringComparison.Ordinal)
            || upper.StartsWith("ALTER ", StringComparison.Ordinal)
            || upper.StartsWith("TRUNCATE ", StringComparison.Ordinal)
            || upper.StartsWith("DECLARE ", StringComparison.Ordinal)
            || (upper.Contains("SELECT ", StringComparison.Ordinal) && upper.Contains(" FROM ", StringComparison.Ordinal));
    }

    private static bool LooksLikeCSharp(string value) =>
        value.Contains("using System", StringComparison.Ordinal)
        || value.Contains("namespace ", StringComparison.Ordinal)
        || value.Contains("public class ", StringComparison.Ordinal)
        || value.Contains("public override ", StringComparison.Ordinal)
        || value.Contains("public void ", StringComparison.Ordinal);

    private static bool LooksLikePowerShell(string value) =>
        value.Contains("Write-Host", StringComparison.OrdinalIgnoreCase)
        || value.Contains("Invoke-RestMethod", StringComparison.OrdinalIgnoreCase)
        || value.Contains("$ErrorActionPreference", StringComparison.OrdinalIgnoreCase)
        || value.Contains("Get-ChildItem", StringComparison.OrdinalIgnoreCase);

    private static bool IsCodeLike(string language, string value) =>
        language != SemanticDiffLanguages.PlainText
        || value.Contains('\n', StringComparison.Ordinal)
        || value.Length > 120;

    // =========================================================================
    // Sensitivity, Redaction & Helpers
    // =========================================================================

    private static bool IsSensitivePropertyName(string? name, string? componentType, ComponentHintsConfig hints)
    {
        if (string.IsNullOrWhiteSpace(name)) return false;
        var trimmed = name.Trim();
        if (ConnectionStringSanitizer.IsSensitivePropertyName(trimmed))
        {
            return true;
        }
        // Strictly additive Layer 4 extraSensitiveProperties (can NEVER un-redact built-in sensitive keys)
        return hints.IsExtraSensitive(componentType, trimmed);
    }

    private static bool IsSensitiveElement(XElement el)
    {
        foreach (var attr in el.Attributes())
        {
            if (attr.Name.LocalName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase))
            {
                var v = attr.Value.Trim();
                if (v is "1" or "-1" || v.Equals("true", StringComparison.OrdinalIgnoreCase)) return true;
            }
            if (attr.Name.LocalName.Equals("state", StringComparison.OrdinalIgnoreCase)
                && attr.Value.Trim().Equals("encrypted", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            if (attr.Name.LocalName.Equals("Salt", StringComparison.OrdinalIgnoreCase)
                || attr.Name.LocalName.Equals("IV", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static bool HasSsisEncryptionAttributes(XElement el) =>
        el.Attributes().Any(a =>
            a.Name.LocalName.Equals("Salt", StringComparison.OrdinalIgnoreCase)
            || a.Name.LocalName.Equals("IV", StringComparison.OrdinalIgnoreCase));

    private static bool IsEncryptedDataElement(XElement el) =>
        el.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase)
        || el.Name.LocalName.Equals("CipherValue", StringComparison.OrdinalIgnoreCase);

    private static NormalizedValue PlainValue(string value, string? propertyNameHint) =>
        new(value, IsSensitive: false, RawHash: Sha256Hex(value), PropertyNameHint: propertyNameHint);

    private static NormalizedValue SensitiveValue(string rawValue, string? propertyNameHint) =>
        new(EncryptedChangedMarker, IsSensitive: true, RawHash: Sha256Hex(rawValue), PropertyNameHint: propertyNameHint);

    private static NormalizedValue MaybeRedactConnectionStringValue(string propertyName, string rawValue)
    {
        if (!propertyName.Contains("ConnectionString", StringComparison.OrdinalIgnoreCase)
            && !ConnectionStringSanitizer.LooksLikeConnectionStringWithSecret(rawValue, requireMultipleOrSemicolon: true))
        {
            return PlainValue(rawValue, propertyName);
        }

        var display = ConnectionStringSanitizer.RedactSensitiveKeys(rawValue, RedactedValueMarker, out var hadSecret);
        if (!hadSecret)
        {
            return PlainValue(rawValue, propertyName);
        }

        return new NormalizedValue(display, IsSensitive: false, RawHash: Sha256Hex(rawValue), PropertyNameHint: propertyName);
    }

    private static string ExtractLeafPropertyName(string path)
    {
        var lastDot = path.LastIndexOf('.');
        var leaf = lastDot >= 0 ? path[(lastDot + 1)..] : path;
        var bracket = leaf.IndexOf('[');
        return bracket > 0 ? leaf[..bracket] : leaf;
    }

    private static string? GetDtsAttr(XElement? el, string localName) =>
        el is null
            ? null
            : (string?)el.Attribute(SsisNamespaces.Dts + localName)
                ?? (string?)el.Attribute(localName);

    private static bool IsTrueAttr(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        var trimmed = value.Trim();
        return trimmed.Equals("True", StringComparison.OrdinalIgnoreCase) || trimmed is "1" or "-1";
    }

    private static string ClassifyExecutableKind(string creationName, string? executableType)
    {
        var raw = $"{creationName} {executableType}".ToLowerInvariant();
        if (raw.Contains("pipeline", StringComparison.Ordinal) || raw.Contains("dataflow", StringComparison.Ordinal)) return "DataFlow";
        if (raw.Contains("executesqltask", StringComparison.Ordinal) || raw.Contains("sqlserver.dts.tasks.executesql", StringComparison.Ordinal)) return "ExecuteSql";
        if (raw.Contains("scripttask", StringComparison.Ordinal)) return "ScriptTask";
        if (raw.Contains("stock:sequence", StringComparison.Ordinal) || raw.Contains(".sequence", StringComparison.Ordinal)) return "Sequence";
        if (raw.Contains("stock:forloop", StringComparison.Ordinal) || raw.Contains(".forloop", StringComparison.Ordinal)) return "ForLoop";
        if (raw.Contains("stock:foreachloop", StringComparison.Ordinal) || raw.Contains(".foreachloop", StringComparison.Ordinal)) return "ForEachLoop";
        if (raw.Contains("filesystemtask", StringComparison.Ordinal)) return "FileSystem";
        if (raw.Contains("ftptask", StringComparison.Ordinal)) return "Ftp";
        if (raw.Contains("executepackagetask", StringComparison.Ordinal)) return "ExecutePackage";
        if (raw.Contains("executeprocesstask", StringComparison.Ordinal)) return "ExecuteProcess";
        if (raw.Contains("sendmailtask", StringComparison.Ordinal)) return "SendMail";
        if (raw.Contains("webservicetask", StringComparison.Ordinal)) return "WebService";
        if (raw.Contains("expressiontask", StringComparison.Ordinal)) return "ExpressionTask";
        return "Other";
    }

    private static string ResolveNodeName(List<SemanticDiffCanvasNode> nodes, string nodeId)
    {
        foreach (var n in nodes)
        {
            if (string.Equals(n.Id, nodeId, StringComparison.OrdinalIgnoreCase))
            {
                return n.Name;
            }
        }
        return nodeId;
    }

    private static (int Added, int Modified, int Removed) CountItemChanges(List<SemanticDiffItem> items)
    {
        var added = 0;
        var modified = 0;
        var removed = 0;
        foreach (var item in items)
        {
            switch (item.ChangeKind)
            {
                case SemanticDiffChangeKinds.Added: added++; break;
                case SemanticDiffChangeKinds.Modified: modified++; break;
                case SemanticDiffChangeKinds.Removed: removed++; break;
            }
        }
        return (added, modified, removed);
    }

    private static string NormalizeLineEndings(string text) =>
        text.Replace("\r\n", "\n", StringComparison.Ordinal).Replace("\r", "\n", StringComparison.Ordinal);

    private static (int Added, int Removed) CountLineDeltas(string before, string after)
    {
        var bLines = before.Length == 0 ? [] : before.Split('\n');
        var aLines = after.Length == 0 ? [] : after.Split('\n');

        var counts = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var line in bLines)
        {
            counts.TryGetValue(line, out var c);
            counts[line] = c + 1;
        }

        var added = 0;
        foreach (var line in aLines)
        {
            if (counts.TryGetValue(line, out var c) && c > 0)
            {
                counts[line] = c - 1;
            }
            else
            {
                added++;
            }
        }

        var removed = 0;
        foreach (var rem in counts.Values)
        {
            removed += rem;
        }
        return (added, removed);
    }

    private static string TruncateForDisplay(string value) =>
        value.Length <= MaxPropertyValueChars ? value : value[..MaxPropertyValueChars] + "\n/* ... truncated ... */";

    private static string Sha256Hex(string value)
    {
        var bytes = Encoding.UTF8.GetBytes(value);
        try
        {
            Span<byte> hash = stackalloc byte[32];
            SHA256.HashData(bytes, hash);
            return Convert.ToHexStringLower(hash);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes);
        }
    }
}
