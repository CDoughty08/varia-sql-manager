using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Xml;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.DataFlow;
using Varia.Ssis.Core.Scripts;

namespace Varia.Backend.SsisStudio;

internal static class SsisGraphLimits
{
    public const int MaxExecutables = 4096;
    public const int MaxConstraints = 8192;
    public const int MaxEventHandlers = 512;
    public const int MaxPropertyExpressions = 512;
    public const int MaxLayoutNodes = 16_384;
    public const int MaxAnnotations = 1024;
    public const int MaxDataFlowLayouts = 1024;
    public const int MaxEventHandlerLayouts = 1024;
    public const int MaxNestingDepth = 48;
    public const int MaxNameChars = 512;
    public const int MaxRefIdChars = 4096;
    public const int MaxCreationNameChars = 1024;
    public const int MaxDescriptionChars = 16_384;
    public const int MaxExpressionChars = 131_072;
    public const int MaxAnnotationChars = 32_768;
    public const int MaxObjectDataXmlChars = 2_097_152;
    public const int MaxForEachXmlChars = 524_288;
    public const int MaxAttributes = 512;
    public const int MaxAttributeKeyChars = 2048;
    public const int MaxAttributeValueChars = 262_144;
}

internal static class PackageGraphMapper
{
    public static string ClassifyExecutableKind(string creationName, string? executableType) =>
        SsisExecutableKinds.Classify(creationName, executableType);

    public static bool IsContainerKind(string kind) =>
        kind is "Sequence" or "ForLoop" or "ForEachLoop";

    public static string ConstraintValueToString(int? value) => value switch
    {
        1 => "Failure",
        2 => "Completion",
        _ => "Success",
    };

    public static int? ConstraintValueToInt(string value) => value switch
    {
        "Failure" => 1,
        "Completion" => 2,
        "Success" => null, // 0 / omitted is canonical Success in SSIS XML
        _ => throw new RequestException("INVALID_PARAMS", $"Unsupported constraint value '{value}'."),
    };

    public static string ConstraintEvalOpToString(int? evalOp) => evalOp switch
    {
        1 => "Expression",
        3 => "ExpressionAndConstraint",
        4 => "ExpressionOrConstraint",
        _ => "Constraint",
    };

    public static int? ConstraintEvalOpToInt(string evalOp) => evalOp switch
    {
        "Expression" => 1,
        "Constraint" => null, // 2 / omitted is canonical Constraint in SSIS XML
        "ExpressionAndConstraint" => 3,
        "ExpressionOrConstraint" => 4,
        _ => throw new RequestException("INVALID_PARAMS", $"Unsupported constraint evalOp '{evalOp}'."),
    };

    private static bool ContainsSensitiveXml(XElement element)
    {
        foreach (var node in element.DescendantsAndSelf())
        {
            var local = node.Name.LocalName;
            if (local.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase)
                || local.Equals("Password", StringComparison.OrdinalIgnoreCase)
                || local.Equals("CipherValue", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            foreach (var attr in node.Attributes())
            {
                if (attr.Name.LocalName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
                    && (attr.Value == "1" || attr.Value.Equals("true", StringComparison.OrdinalIgnoreCase)))
                {
                    return true;
                }
                if (IsSensitiveAttrLocalName(attr.Name.LocalName))
                {
                    return true;
                }
            }
        }
        return false;
    }

    private static readonly HashSet<string> KnownExecutableAttrLocalNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "refId",
        "CreationName",
        "Description",
        "DTSID",
        "ExecutableType",
        "ObjectName",
        "Disabled",
        "DelayValidation",
    };

    private static readonly HashSet<string> KnownEventHandlerAttrLocalNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "refId",
        "CreationName",
        "DTSID",
        "EventID",
        "EventName",
        "Disabled",
        "DelayValidation",
    };

    private static readonly HashSet<string> KnownPackageRootAttrLocalNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "refId",
        "CreationDate",
        "CreationName",
        "CreatorComputerName",
        "CreatorName",
        "Description",
        "DTSID",
        "ExecutableType",
        "LocaleID",
        "ObjectName",
        "PackageType",
        "ProtectionLevel",
        "VersionBuild",
        "VersionGUID",
        "DelayValidation",
        "DisableEventHandlers",
        "MaxConcurrentExecutables",
    };

    private static bool IsKnownExecutableAttr(XName name) =>
        (name.Namespace == SsisNamespaces.Dts || name.Namespace == XNamespace.None)
        && KnownExecutableAttrLocalNames.Contains(name.LocalName);

    private static bool IsKnownEventHandlerAttr(XName name) =>
        (name.Namespace == SsisNamespaces.Dts || name.Namespace == XNamespace.None)
        && KnownEventHandlerAttrLocalNames.Contains(name.LocalName);

    private static bool IsKnownPackageRootAttr(XName name) =>
        (name.Namespace == SsisNamespaces.Dts || name.Namespace == XNamespace.None)
        && KnownPackageRootAttrLocalNames.Contains(name.LocalName);

    private static bool IsSensitiveAttrLocalName(string localName) =>
        localName.Equals("Password", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("PasswordVerifier", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("Salt", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("IV", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase)
        || localName.Equals("CipherValue", StringComparison.OrdinalIgnoreCase);

    private static bool IsProtectedRawObjectData(XElement el) =>
        ContainsSensitiveXml(el)
        || el.ToString(SaveOptions.DisableFormatting).Length > SsisGraphLimits.MaxObjectDataXmlChars;

    private static string FormatAttrKey(XName name)
    {
        if (name.Namespace == SsisNamespaces.Dts) return $"DTS:{name.LocalName}";
        if (name.Namespace == XNamespace.None) return name.LocalName;
        return name.ToString();
    }

    private static XName ParseAttrKey(string key)
    {
        try
        {
            if (key.StartsWith("DTS:", StringComparison.Ordinal))
            {
                var local = key[4..];
                XmlConvert.VerifyNCName(local);
                return SsisNamespaces.Dts + local;
            }
            if (key.StartsWith('{'))
            {
                var close = key.IndexOf('}');
                if (close <= 1 || close >= key.Length - 1)
                    throw new RequestException("INVALID_PARAMS", $"Invalid XML attribute name '{key}'.");
                var ns = key[1..close];
                var local = key[(close + 1)..];
                XmlConvert.VerifyNCName(local);
                return XNamespace.Get(ns) + local;
            }
            XmlConvert.VerifyNCName(key);
            return XName.Get(key);
        }
        catch (RequestException)
        {
            throw;
        }
        catch (Exception ex) when (ex is XmlException or ArgumentException)
        {
            throw new RequestException("INVALID_PARAMS", $"Invalid XML attribute name '{key}'.");
        }
    }

    private static XDocument ParseSafeXmlFragment(string xml, string fieldName)
    {
        try
        {
            return SsisXml.Parse(xml);
        }
        catch (Exception ex) when (ex is XmlException or SsisCoreException or ArgumentException)
        {
            throw new RequestException("INVALID_PARAMS", $"{fieldName} is not valid XML: {ex.Message}");
        }
    }

    private static Dictionary<string, string>? ExportNonSensitiveAttributes(
        Dictionary<XName, string> attrs,
        Func<XName, bool> isKnownAttr)
    {
        if (attrs.Count == 0) return null;
        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (name, value) in attrs)
        {
            if (name.Namespace == XNamespace.Xmlns || name.LocalName == "xmlns") continue;
            if (IsSensitiveAttrLocalName(name.LocalName)) continue;
            if (isKnownAttr(name)) continue;
            map[FormatAttrKey(name)] = value;
        }
        return map.Count > 0 ? map : null;
    }

    private static void ApplyNonSensitiveAttributes(
        Dictionary<XName, string> targetAttrs,
        Dictionary<string, string> incomingAttrs,
        Func<XName, bool> isKnownAttr,
        string fieldPrefix)
    {
        if (incomingAttrs.Count > SsisGraphLimits.MaxAttributes)
            throw new RequestException("INVALID_PARAMS", $"{fieldPrefix}.attributes exceeds maximum count.");
        // Remove prior non-sensitive, non-xmlns attributes while preserving xmlns & sensitive entries untouched.
        var toRemove = targetAttrs.Keys
            .Where(k => k.Namespace != XNamespace.Xmlns && k.LocalName != "xmlns" && !IsSensitiveAttrLocalName(k.LocalName))
            .ToList();
        foreach (var k in toRemove) targetAttrs.Remove(k);
        foreach (var (key, value) in incomingAttrs)
        {
            SsisStudioLimits.RequireBounded(key, $"{fieldPrefix}.attributes key", SsisGraphLimits.MaxAttributeKeyChars);
            SsisStudioLimits.RequireBounded(value, $"{fieldPrefix}.attributes value", SsisGraphLimits.MaxAttributeValueChars, allowEmpty: true);
            if (key.StartsWith("xmlns", StringComparison.OrdinalIgnoreCase)) continue;
            var xname = ParseAttrKey(key);
            if (key.StartsWith('{')
                && xname.Namespace == SsisNamespaces.Dts
                && isKnownAttr(xname))
            {
                throw new RequestException("INVALID_PARAMS", $"Attribute '{key}' targets a reserved DTS attribute.");
            }
            if (xname.Namespace == XNamespace.Xmlns
                || xname.LocalName.Equals("xmlns", StringComparison.OrdinalIgnoreCase)
                || IsSensitiveAttrLocalName(xname.LocalName)
                || isKnownAttr(xname))
            {
                continue;
            }
            if (targetAttrs.ContainsKey(xname))
            {
                throw new RequestException("INVALID_PARAMS", $"Duplicate XML attribute '{key}'.");
            }
            targetAttrs[xname] = value;
        }
    }

    private static void ApplyPropertyExpressions(
        List<SsisPropertyExpression> targetList,
        List<SsisStudioPropertyExpressionDto> incomingList,
        string fieldPrefix)
    {
        if (incomingList.Count > SsisGraphLimits.MaxPropertyExpressions)
            throw new RequestException("INVALID_PARAMS", $"Too many {fieldPrefix} property expressions.");
        targetList.Clear();
        foreach (var pe in incomingList)
        {
            SsisStudioLimits.RequireBounded(pe.Name, $"{fieldPrefix}.propertyExpression.name", SsisGraphLimits.MaxNameChars);
            SsisStudioLimits.RequireBounded(pe.Expression, $"{fieldPrefix}.propertyExpression.expression", SsisGraphLimits.MaxExpressionChars, allowEmpty: true);
            targetList.Add(new SsisPropertyExpression(pe.Name, pe.Expression));
        }
    }

    public static SsisStudioPackagePropertiesDto ToPackagePropertiesDto(DtsxPackage package) => new(
        ObjectName: package.ObjectName,
        Description: package.Description,
        LocaleId: package.LocaleId,
        VersionBuild: package.VersionBuild,
        VersionGuid: package.VersionGuid,
        CreatorName: package.CreatorName,
        CreatorComputerName: package.CreatorComputerName,
        CreationDate: package.CreationDate,
        DtsId: package.DtsId,
        ProtectionLevel: package.ProtectionLevel.ToString(),
        DelayValidation: package.DelayValidation,
        DisableEventHandlers: package.DisableEventHandlers,
        MaxConcurrentExecutables: package.MaxConcurrentExecutables,
        PropertyExpressions: package.PropertyExpressions
            .Select(pe => new SsisStudioPropertyExpressionDto(pe.Name, pe.Expression))
            .ToList(),
        Attributes: ExportNonSensitiveAttributes(package.UnknownAttributes, IsKnownPackageRootAttr));

    public static void ApplyPackageProperties(DtsxPackage package, SsisStudioPackagePropertiesDto dto)
    {
        ArgumentNullException.ThrowIfNull(dto);
        SsisStudioLimits.RequireBounded(dto.ObjectName, "packageProperties.objectName", SsisGraphLimits.MaxNameChars);
        if (dto.Description is not null)
            SsisStudioLimits.RequireBounded(dto.Description, "packageProperties.description", SsisGraphLimits.MaxDescriptionChars, allowEmpty: true);

        if (dto.LocaleId is < 0)
            throw new RequestException("INVALID_PARAMS", "packageProperties.localeId must be a non-negative integer.");
        if (dto.VersionBuild is < 0)
            throw new RequestException("INVALID_PARAMS", "packageProperties.versionBuild must be a non-negative integer.");
        if (dto.MaxConcurrentExecutables is < -1 or > 1024)
            throw new RequestException("INVALID_PARAMS", "packageProperties.maxConcurrentExecutables must be between -1 and 1024.");

        if (!SsisEnumParsing.TryParseProtectionLevel(dto.ProtectionLevel, out var nextProt))
            throw new RequestException("INVALID_PARAMS", $"Unsupported package protectionLevel '{dto.ProtectionLevel}'.");

        if (nextProt is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey
            && nextProt != package.ProtectionLevel)
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                "UserKey (DPAPI) protection level cannot be written in plaintext; choose DontSaveSensitive or a password-encrypted protection level.");
        }

        if (!string.IsNullOrWhiteSpace(dto.ObjectName)
            && !dto.ObjectName.Trim().Equals(package.ObjectName, StringComparison.Ordinal))
        {
            throw new RequestException(
                "INVALID_PARAMS",
                "Package ObjectName is read-only here; rename packages via ssisStudio.renamePackage.");
        }

        // Read-only metadata (ObjectName, VersionGuid, CreatorName, CreatorComputerName, CreationDate, DtsId) is preserved from disk.
        package.Description = string.IsNullOrEmpty(dto.Description) ? null : dto.Description;
        package.LocaleId = dto.LocaleId;
        package.VersionBuild = dto.VersionBuild;
        package.ProtectionLevel = nextProt;
        package.DelayValidation = dto.DelayValidation;
        package.DisableEventHandlers = dto.DisableEventHandlers;
        package.MaxConcurrentExecutables = dto.MaxConcurrentExecutables;

        if (dto.PropertyExpressions is not null)
        {
            ApplyPropertyExpressions(package.PropertyExpressions, dto.PropertyExpressions, "packageProperties");
        }
        if (dto.Attributes is not null)
        {
            ApplyNonSensitiveAttributes(package.UnknownAttributes, dto.Attributes, IsKnownPackageRootAttr, "packageProperties");
        }
    }

    private static string? ExportForEachXml(DtsxExecutable exec)
    {
        var feElements = exec.UnknownElements
            .Where(e => e.Name == SsisNamespaces.Dts + "ForEachEnumerator"
                || e.Name == SsisNamespaces.Dts + "ForEachVariableMappings")
            .ToList();
        if (feElements.Count == 0) return null;
        foreach (var el in feElements)
        {
            if (ContainsSensitiveXml(el)) return null;
        }
        var wrapper = new XElement(
            SsisNamespaces.Dts + "ForEachConfig",
            new XAttribute(XNamespace.Xmlns + "DTS", SsisNamespaces.Dts.NamespaceName),
            feElements.Select(e => new XElement(e)));
        return wrapper.ToString(SaveOptions.DisableFormatting);
    }

    public static SsisStudioExecutableDto ToExecutableDto(DtsxExecutable exec)
    {
        var kind = ClassifyExecutableKind(exec.CreationName, exec.ExecutableType);
        var id = !string.IsNullOrWhiteSpace(exec.DtsId)
            ? exec.DtsId
            : (!string.IsNullOrWhiteSpace(exec.RefId) ? exec.RefId : exec.ObjectName);

        string? objectDataXml = null;
        bool? hasProtectedObjectData = null;
        if (exec.DataFlow is null && exec.RawObjectData is not null)
        {
            if (ContainsSensitiveXml(exec.RawObjectData))
            {
                hasProtectedObjectData = true;
            }
            else
            {
                var serialized = exec.RawObjectData.ToString(SaveOptions.DisableFormatting);
                if (serialized.Length <= SsisGraphLimits.MaxObjectDataXmlChars)
                {
                    objectDataXml = serialized;
                }
                else
                {
                    hasProtectedObjectData = true;
                }
            }
        }

        var attrs = ExportNonSensitiveAttributes(exec.UnknownAttributes, IsKnownExecutableAttr);
        var forEachXml = ExportForEachXml(exec);

        return new SsisStudioExecutableDto(
            Id: id,
            RefId: exec.RefId,
            DtsId: exec.DtsId,
            ObjectName: exec.ObjectName,
            CreationName: exec.CreationName,
            ExecutableType: exec.ExecutableType,
            Kind: kind,
            IsContainer: IsContainerKind(kind),
            Description: exec.Description,
            Disabled: exec.Disabled,
            DelayValidation: exec.DelayValidation,
            HasDataFlow: exec.DataFlow is not null || kind == "DataFlow",
            DataFlowComponentCount: exec.DataFlow?.Components.Count ?? 0,
            PropertyExpressions: exec.PropertyExpressions
                .Select(pe => new SsisStudioPropertyExpressionDto(pe.Name, pe.Expression))
                .ToList(),
            Executables: exec.Executables.Select(ToExecutableDto).ToList(),
            PrecedenceConstraints: ToConstraintDtos(exec.PrecedenceConstraints, exec.Executables),
            EventHandlers: exec.EventHandlers.Select(ToEventHandlerDto).ToList(),
            ObjectDataXml: objectDataXml,
            HasProtectedObjectData: hasProtectedObjectData,
            Attributes: attrs,
            ForEachXml: forEachXml);
    }

    // SSIS takes the first incoming constraint in document order for each destination.
    // Group legacy DTSIDs with the native refId while preserving the original XML endpoints.
    private sealed class ConstraintJoins
    {
        private readonly Dictionary<string, string> _aliases = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, bool> _joins = new(StringComparer.OrdinalIgnoreCase);

        public ConstraintJoins(IEnumerable<DtsxExecutable> siblings)
        {
            foreach (var exec in siblings)
            {
                var key = string.IsNullOrWhiteSpace(exec.RefId) ? exec.ObjectName : exec.RefId;
                foreach (var alias in new[] { exec.RefId, exec.DtsId, exec.DtsId.Trim('{', '}'), exec.ObjectName })
                    if (!string.IsNullOrWhiteSpace(alias)) _aliases.TryAdd(alias.Trim(), key);
            }
        }

        public bool Get(string destination, bool logicalAnd)
        {
            var to = destination.Trim();
            var key = _aliases.GetValueOrDefault(to, to);
            _joins.TryAdd(key, logicalAnd);
            return _joins[key];
        }
    }

    public static List<SsisStudioPrecedenceConstraintDto> ToConstraintDtos(
        IReadOnlyList<DtsxPrecedenceConstraint> constraints, IEnumerable<DtsxExecutable> siblings)
    {
        if (constraints.Count == 0) return [];
        var joins = new ConstraintJoins(siblings);
        return constraints.Select(pc => ToConstraintDto(pc, joins.Get(pc.To, pc.LogicalAnd == true))).ToList();
    }

    private static SsisStudioPrecedenceConstraintDto ToConstraintDto(DtsxPrecedenceConstraint pc, bool logicalAnd)
    {
        var id = !string.IsNullOrWhiteSpace(pc.DtsId)
            ? pc.DtsId
            : (!string.IsNullOrWhiteSpace(pc.RefId) ? pc.RefId : $"{pc.From}->{pc.To}");

        return new SsisStudioPrecedenceConstraintDto(
            Id: id,
            RefId: pc.RefId,
            DtsId: pc.DtsId,
            ObjectName: pc.ObjectName,
            FromRefId: pc.From,
            ToRefId: pc.To,
            Value: ConstraintValueToString(pc.Value),
            EvalOp: ConstraintEvalOpToString(pc.EvalOp),
            Expression: pc.Expression,
            LogicalAnd: logicalAnd,
            Disabled: pc.Disabled);
    }

    public static SsisStudioEventHandlerDto ToEventHandlerDto(DtsxEventHandler eh)
    {
        var id = !string.IsNullOrWhiteSpace(eh.DtsId)
            ? eh.DtsId
            : (!string.IsNullOrWhiteSpace(eh.RefId) ? eh.RefId : eh.EventName);

        return new SsisStudioEventHandlerDto(
            Id: id,
            RefId: eh.RefId,
            DtsId: eh.DtsId,
            EventName: eh.EventName,
            EventId: eh.EventId,
            Disabled: eh.Disabled,
            Executables: eh.Executables.Select(ToExecutableDto).ToList(),
            PrecedenceConstraints: ToConstraintDtos(eh.PrecedenceConstraints, eh.Executables),
            DelayValidation: eh.DelayValidation,
            PropertyExpressions: eh.PropertyExpressions
                .Select(pe => new SsisStudioPropertyExpressionDto(pe.Name, pe.Expression))
                .ToList(),
            Attributes: ExportNonSensitiveAttributes(eh.UnknownAttributes, IsKnownEventHandlerAttr));
    }

    public static SsisStudioLayoutSidecarDto ToLayoutDto(VariaLayoutSidecar sidecar) => new(
        SchemaVersion: sidecar.SchemaVersion,
        PackageName: sidecar.PackageName,
        SeededFromDesignTime: sidecar.SeededFromDesignTime,
        ControlFlow: ToCanvasLayoutDto(sidecar.ControlFlow),
        DataFlows: sidecar.DataFlows.ToDictionary(pair => pair.Key, pair => ToCanvasLayoutDto(pair.Value), StringComparer.Ordinal),
        EventHandlers: sidecar.EventHandlers.ToDictionary(pair => pair.Key, pair => ToCanvasLayoutDto(pair.Value), StringComparer.Ordinal));

    private static SsisStudioCanvasLayoutDto ToCanvasLayoutDto(VariaCanvasLayout canvas) => new(
        Nodes: canvas.Nodes.ToDictionary(
            pair => pair.Key,
            pair => new SsisStudioNodeGeometryDto(pair.Value.X, pair.Value.Y, pair.Value.Width, pair.Value.Height, pair.Value.Collapsed),
            StringComparer.Ordinal),
        Annotations: canvas.Annotations
            .Select(a => new SsisStudioCanvasAnnotationDto(a.Id, a.Text, a.X, a.Y, a.Width, a.Height, a.ParentId))
            .ToList(),
        Viewport: canvas.Viewport is null ? null : new SsisStudioViewportDto(canvas.Viewport.X, canvas.Viewport.Y, canvas.Viewport.Zoom));

    public static VariaLayoutSidecar FromLayoutDto(SsisStudioLayoutSidecarDto dto)
    {
        if (dto is null) throw new RequestException("INVALID_PARAMS", "layout is required.");
        if (dto.SchemaVersion != VariaLayoutSidecar.CurrentSchemaVersion)
            throw new RequestException("INVALID_PARAMS", $"Unsupported layout schemaVersion '{dto.SchemaVersion}'.");
        SsisStudioLimits.RequireBounded(dto.PackageName, "layout.packageName", SsisGraphLimits.MaxNameChars);

        var sidecar = new VariaLayoutSidecar
        {
            SchemaVersion = dto.SchemaVersion,
            PackageName = dto.PackageName,
            SeededFromDesignTime = dto.SeededFromDesignTime,
        };

        PopulateCanvasLayout(dto.ControlFlow, sidecar.ControlFlow, "layout.controlFlow");

        if (dto.DataFlows is not null)
        {
            if (dto.DataFlows.Count > SsisGraphLimits.MaxDataFlowLayouts)
                throw new RequestException("INVALID_PARAMS", "Too many data flow layouts.");
            foreach (var (key, value) in dto.DataFlows)
            {
                SsisStudioLimits.RequireBounded(key, "layout.dataFlows key", SsisGraphLimits.MaxRefIdChars);
                var target = new VariaCanvasLayout();
                PopulateCanvasLayout(value, target, $"layout.dataFlows[{key}]");
                sidecar.DataFlows[key] = target;
            }
        }

        if (dto.EventHandlers is not null)
        {
            if (dto.EventHandlers.Count > SsisGraphLimits.MaxEventHandlerLayouts)
                throw new RequestException("INVALID_PARAMS", "Too many event handler layouts.");
            foreach (var (key, value) in dto.EventHandlers)
            {
                SsisStudioLimits.RequireBounded(key, "layout.eventHandlers key", SsisGraphLimits.MaxRefIdChars);
                var target = new VariaCanvasLayout();
                PopulateCanvasLayout(value, target, $"layout.eventHandlers[{key}]");
                sidecar.EventHandlers[key] = target;
            }
        }

        return sidecar;
    }

    private static void PopulateCanvasLayout(SsisStudioCanvasLayoutDto? dto, VariaCanvasLayout target, string label)
    {
        if (dto is null) throw new RequestException("INVALID_PARAMS", $"{label} is required.");
        if (dto.Nodes is not null)
        {
            if (dto.Nodes.Count > SsisGraphLimits.MaxLayoutNodes)
                throw new RequestException("INVALID_PARAMS", $"{label}.nodes exceeds maximum count.");
            foreach (var (key, geom) in dto.Nodes)
            {
                SsisStudioLimits.RequireBounded(key, $"{label}.nodes key", SsisGraphLimits.MaxRefIdChars);
                RequireFinite(geom.X, $"{label}.nodes.x");
                RequireFinite(geom.Y, $"{label}.nodes.y");
                RequireFiniteRange(geom.Width, 0, 100_000, $"{label}.nodes.width");
                RequireFiniteRange(geom.Height, 0, 100_000, $"{label}.nodes.height");
                target.Nodes[key] = new VariaNodeGeometry(geom.X, geom.Y, geom.Width, geom.Height, geom.Collapsed ?? false);
            }
        }

        if (dto.Annotations is not null)
        {
            if (dto.Annotations.Count > SsisGraphLimits.MaxAnnotations)
                throw new RequestException("INVALID_PARAMS", $"{label}.annotations exceeds maximum count.");
            foreach (var ann in dto.Annotations)
            {
                SsisStudioLimits.RequireBounded(ann.Id, $"{label}.annotations.id", SsisGraphLimits.MaxRefIdChars);
                SsisStudioLimits.RequireBounded(ann.Text, $"{label}.annotations.text", SsisGraphLimits.MaxAnnotationChars, allowEmpty: true);
                if (ann.ParentId is not null)
                {
                    SsisStudioLimits.RequireBounded(ann.ParentId, $"{label}.annotations.parentId", SsisGraphLimits.MaxRefIdChars);
                }
                RequireFinite(ann.X, $"{label}.annotations.x");
                RequireFinite(ann.Y, $"{label}.annotations.y");
                RequireFiniteRange(ann.Width, 0, 100_000, $"{label}.annotations.width");
                RequireFiniteRange(ann.Height, 0, 100_000, $"{label}.annotations.height");
                target.Annotations.Add(new VariaCanvasAnnotation(ann.Id, ann.Text, ann.X, ann.Y, ann.Width, ann.Height, ann.ParentId));
            }
        }

        if (dto.Viewport is not null)
        {
            RequireFinite(dto.Viewport.X, $"{label}.viewport.x");
            RequireFinite(dto.Viewport.Y, $"{label}.viewport.y");
            RequireFiniteRange(dto.Viewport.Zoom, 0.0001, 16, $"{label}.viewport.zoom");
            target.Viewport = new VariaViewport(dto.Viewport.X, dto.Viewport.Y, dto.Viewport.Zoom);
        }
    }

    public static void MergeGraphIntoPackage(
        DtsxPackage package,
        List<SsisStudioExecutableDto> incomingExecutables,
        List<SsisStudioPrecedenceConstraintDto> incomingConstraints,
        List<SsisStudioEventHandlerDto> incomingEventHandlers)
    {
        var existingExecByDtsId = new Dictionary<string, DtsxExecutable>(StringComparer.OrdinalIgnoreCase);
        var existingExecByRefId = new Dictionary<string, DtsxExecutable>(StringComparer.OrdinalIgnoreCase);
        IndexExecutables(package.Executables, existingExecByDtsId, existingExecByRefId);
        foreach (var eh in package.EventHandlers)
        {
            IndexExecutables(eh.Executables, existingExecByDtsId, existingExecByRefId);
        }

        var existingPcByDtsId = new Dictionary<string, DtsxPrecedenceConstraint>(StringComparer.OrdinalIgnoreCase);
        var existingPcByRefId = new Dictionary<string, DtsxPrecedenceConstraint>(StringComparer.OrdinalIgnoreCase);
        IndexConstraints(package.PrecedenceConstraints, existingPcByDtsId, existingPcByRefId);
        IndexContainerConstraints(package.Executables, existingPcByDtsId, existingPcByRefId);
        foreach (var eh in package.EventHandlers)
        {
            IndexConstraints(eh.PrecedenceConstraints, existingPcByDtsId, existingPcByRefId);
            IndexContainerConstraints(eh.Executables, existingPcByDtsId, existingPcByRefId);
        }

        var existingEhByDtsId = new Dictionary<string, DtsxEventHandler>(StringComparer.OrdinalIgnoreCase);
        var existingEhByRefId = new Dictionary<string, DtsxEventHandler>(StringComparer.OrdinalIgnoreCase);
        IndexEventHandlers(package.EventHandlers, existingEhByDtsId, existingEhByRefId);
        IndexContainerEventHandlers(package.Executables, existingEhByDtsId, existingEhByRefId);

        var parentRef = string.IsNullOrWhiteSpace(package.RefId) ? "Package" : package.RefId;
        var counts = new GraphCounters();
        var claims = new GraphClaims();

        var mergedExecs = MergeExecutableList(
            incomingExecutables,
            parentRef,
            depth: 0,
            counts,
            claims,
            existingExecByDtsId,
            existingExecByRefId,
            existingPcByDtsId,
            existingPcByRefId,
            existingEhByDtsId,
            existingEhByRefId);

        var mergedConstraints = MergeConstraintList(
            incomingConstraints,
            mergedExecs,
            parentRef,
            counts,
            claims,
            existingPcByDtsId,
            existingPcByRefId);

        var mergedHandlers = MergeEventHandlerList(
            incomingEventHandlers,
            parentRef,
            depth: 0,
            counts,
            claims,
            existingExecByDtsId,
            existingExecByRefId,
            existingPcByDtsId,
            existingPcByRefId,
            existingEhByDtsId,
            existingEhByRefId);

        package.Executables.Clear();
        package.Executables.AddRange(mergedExecs);
        package.PrecedenceConstraints.Clear();
        package.PrecedenceConstraints.AddRange(mergedConstraints);
        package.EventHandlers.Clear();
        package.EventHandlers.AddRange(mergedHandlers);
    }

    private sealed class GraphCounters
    {
        public int Executables;
        public int Constraints;
        public int EventHandlers;
    }

    private sealed class GraphClaims
    {
        public HashSet<DtsxExecutable> ExecInstances { get; } = new(ReferenceEqualityComparer.Instance);
        public HashSet<DtsxPrecedenceConstraint> ConstraintInstances { get; } = new(ReferenceEqualityComparer.Instance);
        public HashSet<DtsxEventHandler> HandlerInstances { get; } = new(ReferenceEqualityComparer.Instance);
        public HashSet<string> ExecDtsIds { get; } = new(StringComparer.OrdinalIgnoreCase);
        public HashSet<string> ConstraintDtsIds { get; } = new(StringComparer.OrdinalIgnoreCase);
        public HashSet<string> HandlerDtsIds { get; } = new(StringComparer.OrdinalIgnoreCase);
    }

    private static List<DtsxExecutable> MergeExecutableList(
        List<SsisStudioExecutableDto> dtos,
        string parentRefId,
        int depth,
        GraphCounters counts,
        GraphClaims claims,
        Dictionary<string, DtsxExecutable> existingByDtsId,
        Dictionary<string, DtsxExecutable> existingByRefId,
        Dictionary<string, DtsxPrecedenceConstraint> existingPcByDtsId,
        Dictionary<string, DtsxPrecedenceConstraint> existingPcByRefId,
        Dictionary<string, DtsxEventHandler> existingEhByDtsId,
        Dictionary<string, DtsxEventHandler> existingEhByRefId)
    {
        if (depth > SsisGraphLimits.MaxNestingDepth)
            throw new RequestException("INVALID_PARAMS", "Container nesting depth exceeds maximum allowed limit.");

        var result = new List<DtsxExecutable>(dtos.Count);
        foreach (var dto in dtos)
        {
            counts.Executables++;
            if (counts.Executables > SsisGraphLimits.MaxExecutables)
                throw new RequestException("INVALID_PARAMS", $"Executable count exceeds maximum of {SsisGraphLimits.MaxExecutables}.");

            SsisStudioLimits.RequireBounded(dto.ObjectName, "executable.objectName", SsisGraphLimits.MaxNameChars);
            SsisStudioLimits.RequireBounded(dto.CreationName, "executable.creationName", SsisGraphLimits.MaxCreationNameChars);
            if (dto.Description is not null)
                SsisStudioLimits.RequireBounded(dto.Description, "executable.description", SsisGraphLimits.MaxDescriptionChars, allowEmpty: true);

            DtsxExecutable? existing = null;
            if (!string.IsNullOrWhiteSpace(dto.DtsId))
                existingByDtsId.TryGetValue(dto.DtsId, out existing);
            if (existing is null && !string.IsNullOrWhiteSpace(dto.RefId))
                existingByRefId.TryGetValue(dto.RefId, out existing);

            if (existing is not null && !claims.ExecInstances.Add(existing))
                throw new RequestException("INVALID_PARAMS", $"Duplicate or cyclic executable reference '{dto.ObjectName}'.");

            if (!string.IsNullOrWhiteSpace(dto.DtsId))
                SsisStudioLimits.RequireBounded(dto.DtsId, "executable.dtsId", SsisGraphLimits.MaxRefIdChars);
            if (dto.ExecutableType is not null)
                SsisStudioLimits.RequireBounded(dto.ExecutableType, "executable.executableType", SsisGraphLimits.MaxCreationNameChars, allowEmpty: true);

            var dtsId = !string.IsNullOrWhiteSpace(dto.DtsId)
                ? dto.DtsId
                : (existing is not null && !string.IsNullOrWhiteSpace(existing.DtsId)
                    ? existing.DtsId
                    : $"{{{Guid.NewGuid().ToString("D").ToUpperInvariant()}}}");
            if (!claims.ExecDtsIds.Add(dtsId))
                throw new RequestException("INVALID_PARAMS", $"Duplicate executable DtsId '{dtsId}'.");

            var refId = !string.IsNullOrWhiteSpace(dto.RefId)
                ? dto.RefId
                : $"{parentRefId}\\{dto.ObjectName}";
            SsisStudioLimits.RequireBounded(refId, "executable.refId", SsisGraphLimits.MaxRefIdChars);

            var target = existing ?? new DtsxExecutable
            {
                ObjectName = dto.ObjectName,
                CreationName = dto.CreationName,
            };

            var oldRefId = existing?.RefId;
            target.DtsId = dtsId;
            target.RefId = refId;
            target.ObjectName = dto.ObjectName;
            target.CreationName = dto.CreationName;
            target.ExecutableType = string.IsNullOrWhiteSpace(dto.ExecutableType)
                ? (target.ExecutableType ?? dto.CreationName)
                : dto.ExecutableType;
            target.Description = dto.Description;
            target.Disabled = dto.Disabled;
            target.DelayValidation = dto.DelayValidation;

            // H-10: Keep inner Data Flow pipeline RefId/Id/StartId/EndId/LineageId prefixes in lockstep
            // with .varia.json when a Data Flow Task or enclosing container is renamed or reparented.
            if (existing is not null
                && target.DataFlow is not null
                && !string.IsNullOrWhiteSpace(oldRefId)
                && !oldRefId.Equals(refId, StringComparison.OrdinalIgnoreCase))
            {
                DataFlowPipelineEditor.CascadeTaskRefIdPrefix(target.DataFlow, oldRefId, refId);
            }

            // Preserve existing DataFlow / RawObjectData / ExtraObjectDataElements / Variables / UnknownAttributes / UnknownElements!
            if (existing is null && ClassifyExecutableKind(dto.CreationName, dto.ExecutableType) == "DataFlow" && target.DataFlow is null)
            {
                target.DataFlow = new DtsxDataFlowPipeline();
            }

            if (dto.ObjectDataXml is not null && dto.HasProtectedObjectData != true && target.DataFlow is null)
            {
                if (dto.ObjectDataXml.Length > SsisGraphLimits.MaxObjectDataXmlChars)
                    throw new RequestException("INVALID_PARAMS", "executable.objectDataXml exceeds maximum length.");
                if (target.RawObjectData is null || !IsProtectedRawObjectData(target.RawObjectData))
                {
                    if (string.IsNullOrWhiteSpace(dto.ObjectDataXml))
                    {
                        target.RawObjectData = null;
                    }
                    else
                    {
                        var parsedObjDoc = ParseSafeXmlFragment(dto.ObjectDataXml, "executable.objectDataXml");
                        var parsedObjRoot = parsedObjDoc.Root
                            ?? throw new RequestException("INVALID_PARAMS", "executable.objectDataXml must contain a root element.");
                        if (parsedObjRoot.Name != SsisNamespaces.Dts + "ObjectData")
                            throw new RequestException("INVALID_PARAMS", "executable.objectDataXml root must be <DTS:ObjectData>.");
                        if (ContainsSensitiveXml(parsedObjRoot))
                            throw new RequestException("INVALID_PARAMS", "executable.objectDataXml cannot contain encrypted or sensitive nodes.");
                        target.RawObjectData = new XElement(parsedObjRoot);
                    }
                }
            }

            if (dto.Attributes is not null)
            {
                ApplyNonSensitiveAttributes(target.UnknownAttributes, dto.Attributes, IsKnownExecutableAttr, "executable");
            }

            if (dto.ForEachXml is not null)
            {
                if (dto.ForEachXml.Length > SsisGraphLimits.MaxForEachXmlChars)
                    throw new RequestException("INVALID_PARAMS", "executable.forEachXml exceeds maximum length.");
                var hasProtectedFe = target.UnknownElements.Any(e =>
                    (e.Name == SsisNamespaces.Dts + "ForEachEnumerator" || e.Name == SsisNamespaces.Dts + "ForEachVariableMappings")
                    && ContainsSensitiveXml(e));
                if (!hasProtectedFe)
                {
                    target.UnknownElements.RemoveAll(e =>
                        e.Name == SsisNamespaces.Dts + "ForEachEnumerator"
                        || e.Name == SsisNamespaces.Dts + "ForEachVariableMappings");
                    if (!string.IsNullOrWhiteSpace(dto.ForEachXml))
                    {
                        var parsedFeDoc = ParseSafeXmlFragment(dto.ForEachXml, "executable.forEachXml");
                        var parsedFeRoot = parsedFeDoc.Root
                            ?? throw new RequestException("INVALID_PARAMS", "executable.forEachXml must contain a root element.");
                        if (ContainsSensitiveXml(parsedFeRoot))
                            throw new RequestException("INVALID_PARAMS", "executable.forEachXml cannot contain sensitive or encrypted nodes.");
                        foreach (var child in parsedFeRoot.Elements())
                        {
                            if (child.Name == SsisNamespaces.Dts + "ForEachEnumerator"
                                || child.Name == SsisNamespaces.Dts + "ForEachVariableMappings")
                            {
                                target.UnknownElements.Add(new XElement(child));
                            }
                        }
                    }
                }
            }

            if (dto.PropertyExpressions is not null)
            {
                ApplyPropertyExpressions(target.PropertyExpressions, dto.PropertyExpressions, "executable");
            }

            var nestedExecs = MergeExecutableList(
                dto.Executables ?? [],
                refId,
                depth + 1,
                counts,
                claims,
                existingByDtsId,
                existingByRefId,
                existingPcByDtsId,
                existingPcByRefId,
                existingEhByDtsId,
                existingEhByRefId);
            target.Executables.Clear();
            target.Executables.AddRange(nestedExecs);

            var nestedConstraints = MergeConstraintList(
                dto.PrecedenceConstraints ?? [],
                nestedExecs,
                refId,
                counts,
                claims,
                existingPcByDtsId,
                existingPcByRefId);
            target.PrecedenceConstraints.Clear();
            target.PrecedenceConstraints.AddRange(nestedConstraints);

            var nestedHandlers = MergeEventHandlerList(
                dto.EventHandlers ?? [],
                refId,
                depth + 1,
                counts,
                claims,
                existingByDtsId,
                existingByRefId,
                existingPcByDtsId,
                existingPcByRefId,
                existingEhByDtsId,
                existingEhByRefId);
            target.EventHandlers.Clear();
            target.EventHandlers.AddRange(nestedHandlers);

            result.Add(target);
        }

        return result;
    }

    private static List<DtsxPrecedenceConstraint> MergeConstraintList(
        List<SsisStudioPrecedenceConstraintDto> dtos,
        List<DtsxExecutable> siblings,
        string parentRefId,
        GraphCounters counts,
        GraphClaims claims,
        Dictionary<string, DtsxPrecedenceConstraint> existingByDtsId,
        Dictionary<string, DtsxPrecedenceConstraint> existingByRefId)
    {
        if (dtos.Count == 0) return [];
        var joins = new ConstraintJoins(siblings);
        var result = new List<DtsxPrecedenceConstraint>(dtos.Count);
        for (var i = 0; i < dtos.Count; i++)
        {
            var dto = dtos[i];
            counts.Constraints++;
            if (counts.Constraints > SsisGraphLimits.MaxConstraints)
                throw new RequestException("INVALID_PARAMS", $"Precedence constraint count exceeds maximum of {SsisGraphLimits.MaxConstraints}.");

            SsisStudioLimits.RequireBounded(dto.FromRefId, "constraint.fromRefId", SsisGraphLimits.MaxRefIdChars);
            SsisStudioLimits.RequireBounded(dto.ToRefId, "constraint.toRefId", SsisGraphLimits.MaxRefIdChars);
            if (dto.Expression is not null)
                SsisStudioLimits.RequireBounded(dto.Expression, "constraint.expression", SsisGraphLimits.MaxExpressionChars, allowEmpty: true);

            DtsxPrecedenceConstraint? existing = null;
            if (!string.IsNullOrWhiteSpace(dto.DtsId))
                existingByDtsId.TryGetValue(dto.DtsId, out existing);
            if (existing is null && !string.IsNullOrWhiteSpace(dto.RefId))
                existingByRefId.TryGetValue(dto.RefId, out existing);

            if (existing is not null && !claims.ConstraintInstances.Add(existing))
                throw new RequestException("INVALID_PARAMS", $"Duplicate precedence constraint reference '{dto.ObjectName}'.");

            var objectName = string.IsNullOrWhiteSpace(dto.ObjectName)
                ? (existing is not null && !string.IsNullOrWhiteSpace(existing.ObjectName)
                    ? existing.ObjectName
                    : (i == 0 ? "Constraint" : $"Constraint {i}"))
                : dto.ObjectName;
            SsisStudioLimits.RequireBounded(objectName, "constraint.objectName", SsisGraphLimits.MaxNameChars);

            if (!string.IsNullOrWhiteSpace(dto.DtsId))
                SsisStudioLimits.RequireBounded(dto.DtsId, "constraint.dtsId", SsisGraphLimits.MaxRefIdChars);
            var dtsId = !string.IsNullOrWhiteSpace(dto.DtsId)
                ? dto.DtsId
                : (existing is not null && !string.IsNullOrWhiteSpace(existing.DtsId)
                    ? existing.DtsId
                    : $"{{{Guid.NewGuid().ToString("D").ToUpperInvariant()}}}");
            if (!claims.ConstraintDtsIds.Add(dtsId))
                throw new RequestException("INVALID_PARAMS", $"Duplicate precedence constraint DtsId '{dtsId}'.");

            var refId = !string.IsNullOrWhiteSpace(dto.RefId)
                ? dto.RefId
                : $"{parentRefId}.PrecedenceConstraints[{objectName}]";
            SsisStudioLimits.RequireBounded(refId, "constraint.refId", SsisGraphLimits.MaxRefIdChars);

            var target = existing ?? new DtsxPrecedenceConstraint
            {
                From = dto.FromRefId,
                To = dto.ToRefId,
            };

            target.DtsId = dtsId;
            target.RefId = refId;
            target.ObjectName = objectName;
            target.From = dto.FromRefId;
            target.To = dto.ToRefId;
            target.Value = ConstraintValueToInt(dto.Value);
            target.EvalOp = ConstraintEvalOpToInt(dto.EvalOp);
            target.Expression = string.IsNullOrWhiteSpace(dto.Expression) ? null : dto.Expression;
            // SSIS writes True for AND and omits LogicalAnd for OR. Keep an existing explicit False on unrelated edits.
            var logicalAnd = joins.Get(dto.ToRefId, dto.LogicalAnd);
            if (target.LogicalAnd.GetValueOrDefault() != logicalAnd)
                target.LogicalAnd = logicalAnd ? true : null;
            target.Disabled = dto.Disabled;

            result.Add(target);
        }

        return result;
    }

    private static List<DtsxEventHandler> MergeEventHandlerList(
        List<SsisStudioEventHandlerDto> dtos,
        string parentRefId,
        int depth,
        GraphCounters counts,
        GraphClaims claims,
        Dictionary<string, DtsxExecutable> existingExecByDtsId,
        Dictionary<string, DtsxExecutable> existingExecByRefId,
        Dictionary<string, DtsxPrecedenceConstraint> existingPcByDtsId,
        Dictionary<string, DtsxPrecedenceConstraint> existingPcByRefId,
        Dictionary<string, DtsxEventHandler> existingEhByDtsId,
        Dictionary<string, DtsxEventHandler> existingEhByRefId)
    {
        var result = new List<DtsxEventHandler>(dtos.Count);
        foreach (var dto in dtos)
        {
            counts.EventHandlers++;
            if (counts.EventHandlers > SsisGraphLimits.MaxEventHandlers)
                throw new RequestException("INVALID_PARAMS", $"Event handler count exceeds maximum of {SsisGraphLimits.MaxEventHandlers}.");

            SsisStudioLimits.RequireBounded(dto.EventName, "eventHandler.eventName", SsisGraphLimits.MaxNameChars);

            DtsxEventHandler? existing = null;
            if (!string.IsNullOrWhiteSpace(dto.DtsId))
                existingEhByDtsId.TryGetValue(dto.DtsId, out existing);
            if (existing is null && !string.IsNullOrWhiteSpace(dto.RefId))
                existingEhByRefId.TryGetValue(dto.RefId, out existing);

            if (existing is not null && !claims.HandlerInstances.Add(existing))
                throw new RequestException("INVALID_PARAMS", $"Duplicate event handler reference '{dto.EventName}'.");

            if (!string.IsNullOrWhiteSpace(dto.DtsId))
                SsisStudioLimits.RequireBounded(dto.DtsId, "eventHandler.dtsId", SsisGraphLimits.MaxRefIdChars);
            if (dto.EventId is not null)
                SsisStudioLimits.RequireBounded(dto.EventId, "eventHandler.eventId", SsisGraphLimits.MaxNameChars, allowEmpty: true);
            var dtsId = !string.IsNullOrWhiteSpace(dto.DtsId)
                ? dto.DtsId
                : (existing is not null && !string.IsNullOrWhiteSpace(existing.DtsId)
                    ? existing.DtsId
                    : $"{{{Guid.NewGuid().ToString("D").ToUpperInvariant()}}}");
            if (!claims.HandlerDtsIds.Add(dtsId))
                throw new RequestException("INVALID_PARAMS", $"Duplicate event handler DtsId '{dtsId}'.");

            var refId = !string.IsNullOrWhiteSpace(dto.RefId)
                ? dto.RefId
                : $"{parentRefId}.EventHandlers[{dto.EventName}]";
            SsisStudioLimits.RequireBounded(refId, "eventHandler.refId", SsisGraphLimits.MaxRefIdChars);

            var target = existing ?? new DtsxEventHandler
            {
                EventName = dto.EventName,
                CreationName = "Microsoft.EventHandler",
            };

            target.DtsId = dtsId;
            target.RefId = refId;
            target.EventName = dto.EventName;
            if (!string.IsNullOrWhiteSpace(dto.EventId)) target.EventId = dto.EventId;
            target.Disabled = dto.Disabled;
            if (dto.DelayValidation.HasValue)
            {
                target.DelayValidation = dto.DelayValidation.Value;
            }
            if (dto.PropertyExpressions is not null)
            {
                ApplyPropertyExpressions(target.PropertyExpressions, dto.PropertyExpressions, "eventHandler");
            }
            if (dto.Attributes is not null)
            {
                ApplyNonSensitiveAttributes(target.UnknownAttributes, dto.Attributes, IsKnownEventHandlerAttr, "eventHandler");
            }

            var childExecs = MergeExecutableList(
                dto.Executables ?? [],
                refId,
                depth + 1,
                counts,
                claims,
                existingExecByDtsId,
                existingExecByRefId,
                existingPcByDtsId,
                existingPcByRefId,
                existingEhByDtsId,
                existingEhByRefId);
            target.Executables.Clear();
            target.Executables.AddRange(childExecs);

            var childConstraints = MergeConstraintList(
                dto.PrecedenceConstraints ?? [],
                childExecs,
                refId,
                counts,
                claims,
                existingPcByDtsId,
                existingPcByRefId);
            target.PrecedenceConstraints.Clear();
            target.PrecedenceConstraints.AddRange(childConstraints);

            result.Add(target);
        }

        return result;
    }

    private static void IndexExecutables(
        List<DtsxExecutable> list,
        Dictionary<string, DtsxExecutable> byDtsId,
        Dictionary<string, DtsxExecutable> byRefId)
    {
        foreach (var exec in list)
        {
            if (!string.IsNullOrWhiteSpace(exec.DtsId)) byDtsId.TryAdd(exec.DtsId, exec);
            if (!string.IsNullOrWhiteSpace(exec.RefId)) byRefId.TryAdd(exec.RefId, exec);
            IndexExecutables(exec.Executables, byDtsId, byRefId);
            foreach (var eh in exec.EventHandlers)
            {
                IndexExecutables(eh.Executables, byDtsId, byRefId);
            }
        }
    }

    private static void IndexConstraints(
        List<DtsxPrecedenceConstraint> list,
        Dictionary<string, DtsxPrecedenceConstraint> byDtsId,
        Dictionary<string, DtsxPrecedenceConstraint> byRefId)
    {
        foreach (var pc in list)
        {
            if (!string.IsNullOrWhiteSpace(pc.DtsId)) byDtsId.TryAdd(pc.DtsId, pc);
            if (!string.IsNullOrWhiteSpace(pc.RefId)) byRefId.TryAdd(pc.RefId, pc);
        }
    }

    private static void IndexContainerConstraints(
        List<DtsxExecutable> list,
        Dictionary<string, DtsxPrecedenceConstraint> byDtsId,
        Dictionary<string, DtsxPrecedenceConstraint> byRefId)
    {
        foreach (var exec in list)
        {
            IndexConstraints(exec.PrecedenceConstraints, byDtsId, byRefId);
            IndexContainerConstraints(exec.Executables, byDtsId, byRefId);
            foreach (var eh in exec.EventHandlers)
            {
                IndexConstraints(eh.PrecedenceConstraints, byDtsId, byRefId);
                IndexContainerConstraints(eh.Executables, byDtsId, byRefId);
            }
        }
    }

    private static void IndexEventHandlers(
        List<DtsxEventHandler> list,
        Dictionary<string, DtsxEventHandler> byDtsId,
        Dictionary<string, DtsxEventHandler> byRefId)
    {
        foreach (var eh in list)
        {
            if (!string.IsNullOrWhiteSpace(eh.DtsId)) byDtsId.TryAdd(eh.DtsId, eh);
            if (!string.IsNullOrWhiteSpace(eh.RefId)) byRefId.TryAdd(eh.RefId, eh);
        }
    }

    private static void IndexContainerEventHandlers(
        List<DtsxExecutable> list,
        Dictionary<string, DtsxEventHandler> byDtsId,
        Dictionary<string, DtsxEventHandler> byRefId)
    {
        foreach (var exec in list)
        {
            IndexEventHandlers(exec.EventHandlers, byDtsId, byRefId);
            IndexContainerEventHandlers(exec.Executables, byDtsId, byRefId);
        }
    }

    private static void RequireFinite(double value, string name)
    {
        if (!double.IsFinite(value))
            throw new RequestException("INVALID_PARAMS", $"{name} must be a finite number.");
    }

    private static void RequireFiniteRange(double value, double min, double max, string name)
    {
        if (!double.IsFinite(value) || value < min || value > max)
            throw new RequestException("INVALID_PARAMS", $"{name} must be between {min} and {max}.");
    }

    public static void WriteTextAtomic(string canonicalRoot, string targetPath, string content) =>
        SsisAtomicFile.WriteUtf8ContainedAtomic(canonicalRoot, targetPath, content, createDirectory: true);

    public static (DtsxPackage Package, string? PasswordUsed) LoadPackageForEditing(
        SsisStudioWorkspaceState state,
        string canonicalRoot,
        string resolvedPkg,
        string? solutionSessionId,
        string? projectKey)
    {
        var doc = SsisXml.LoadFile(canonicalRoot, resolvedPkg);
        var xml = SsisXml.WriteCanonical(doc);
        string? passwordUsed = null;

        if (SsisProjectInspector.HasEncryptedXml(doc))
        {
            var rawProt = doc.Root?.Attribute(SsisNamespaces.Dts + "ProtectionLevel")?.Value;
            if (SsisEnumParsing.TryParseProtectionLevel(rawProt, out var parsedProt)
                && parsedProt is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    "UserKey (DPAPI) encrypted packages require Windows DPAPI decryption via Varia.SsisHost.");
            }
            if (string.IsNullOrWhiteSpace(solutionSessionId)
                || string.IsNullOrWhiteSpace(projectKey)
                || !state.TryGetProjectPassword(solutionSessionId, projectKey, out var cachedPassword))
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidPassword, "Encrypted package requires an unlocked project session.");
            }
            xml = state.PasswordCrypto.DecryptPackageXml(xml, cachedPassword.AsSpan());
            passwordUsed = cachedPassword;
        }
        else
        {
            SsisCiphertext.RequireReadable(doc, Path.GetFileName(resolvedPkg));
        }

        return (DtsxSerializer.Parse(xml), passwordUsed);
    }

    /// <summary>
    /// Writes the layout sidecar while preserving any extra top-level JSON sections on disk (such as PR 4A-1's
    /// <c>scripts</c>) and preserving existing <c>dataFlows</c> entries when the incoming layout carries none.
    /// </summary>
    public static void WriteSidecarPreservingUnknownSections(
        string canonicalRoot,
        string sidecarPath,
        VariaLayoutSidecar incoming)
    {
        var freshJson = VariaLayoutSerializer.WriteJson(incoming);
        var safePath = SsisPathGuard.ResolveContainedPath(canonicalRoot, sidecarPath);

        if (File.Exists(safePath))
        {
            var info = new FileInfo(safePath);
            if (info.Length <= VariaLayoutSerializer.MaxSidecarBytes)
            {
                try
                {
                    var existingNode = JsonNode.Parse(SsisAtomicFile.ReadAllTextShared(safePath)) as JsonObject;
                    var freshNode = JsonNode.Parse(freshJson) as JsonObject;
                    if (existingNode is not null && freshNode is not null)
                    {
                        foreach (var prop in existingNode)
                        {
                            if (!freshNode.ContainsKey(prop.Key) && prop.Value is not null)
                            {
                                freshNode[prop.Key] = prop.Value.DeepClone();
                            }
                        }
                        if (incoming.DataFlows.Count == 0
                            && existingNode["dataFlows"] is JsonObject existingDf
                            && existingDf.Count > 0)
                        {
                            freshNode["dataFlows"] = existingDf.DeepClone();
                        }
                        if (incoming.Scripts.Count == 0
                            && existingNode["scripts"] is JsonObject existingScripts
                            && existingScripts.Count > 0)
                        {
                            freshNode["scripts"] = existingScripts.DeepClone();
                        }
                        if ((incoming.BlueprintInstances is null || incoming.BlueprintInstances.Count == 0)
                            && existingNode["blueprintInstances"] is JsonObject existingBlueprints
                            && existingBlueprints.Count > 0)
                        {
                            freshNode["blueprintInstances"] = existingBlueprints.DeepClone();
                        }
                        var merged = freshNode.ToJsonString(new JsonSerializerOptions { WriteIndented = true, NewLine = "\n" })
                            .Replace("\r\n", "\n");
                        if (!merged.EndsWith('\n')) merged += "\n";
                        WriteTextAtomic(canonicalRoot, safePath, merged);
                        return;
                    }
                }
                catch (JsonException)
                {
                    // Fall back to writing clean canonical JSON if the prior sidecar was malformed.
                }
            }
        }

        WriteTextAtomic(canonicalRoot, safePath, freshJson);
    }

    /// <summary>Lets the script links of tasks and components that this save renamed follow them in the layout sidecar.</summary>
    public static void MoveScriptBindings(string canonicalRoot, string sidecarPath, ScriptBindingTracker scripts)
    {
        var info = new FileInfo(SsisPathGuard.ResolveContainedPath(canonicalRoot, sidecarPath));
        if (!info.Exists || info.Length > VariaLayoutSerializer.MaxSidecarBytes) return;
        VariaLayoutSidecar sidecar;
        try
        {
            sidecar = VariaLayoutSerializer.ParseJson(SsisAtomicFile.ReadAllTextShared(info.FullName));
        }
        catch (SsisCoreException)
        {
            // A sidecar that cannot be read links nothing, and the package is saved without it all the same.
            return;
        }
        if (scripts.MoveBindings(sidecar)) WriteSidecarPreservingUnknownSections(canonicalRoot, sidecarPath, sidecar);
    }
}

internal sealed class LoadPackageGraphHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.loadPackageGraph";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioLoadPackageGraphArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);

        var fileSha256 = SsisFileRevisions.HashFile(resolvedPkg);
        var (package, _) = PackageGraphMapper.LoadPackageForEditing(
            state,
            canonicalRoot,
            resolvedPkg,
            args.SolutionSessionId,
            args.ProjectKey);

        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, resolvedPkg, package, persistIfSeeded: false);

        var result = new SsisStudioLoadPackageGraphResult(
            PackageName: package.ObjectName,
            DtsId: package.DtsId,
            RefId: package.RefId,
            ProtectionLevel: package.ProtectionLevel.ToString(),
            PackageProperties: PackageGraphMapper.ToPackagePropertiesDto(package),
            Executables: package.Executables.Select(PackageGraphMapper.ToExecutableDto).ToList(),
            PrecedenceConstraints: PackageGraphMapper.ToConstraintDtos(package.PrecedenceConstraints, package.Executables),
            EventHandlers: package.EventHandlers.Select(PackageGraphMapper.ToEventHandlerDto).ToList(),
            Layout: PackageGraphMapper.ToLayoutDto(sidecar),
            FileSha256: fileSha256);

        return result;
    }
}

internal sealed class SavePackageLayoutHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.savePackageLayout";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioSavePackageLayoutArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var sidecar = PackageGraphMapper.FromLayoutDto(args.Layout);
        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLockAsync(sidecarPath, token).ConfigureAwait(false);
        PackageGraphMapper.WriteSidecarPreservingUnknownSections(canonicalRoot, sidecarPath, sidecar);

        // Strictly Clean Git Separation: .dtsx is NEVER touched when saving geometry/pan/zoom/collapse layout!
        return new SsisStudioSavePackageLayoutResult(Saved: true);
    }
}

internal sealed class SavePackageGraphHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.savePackageGraph";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioSavePackageGraphArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);
        PackageFileGuard.RequireUnchanged(resolvedPkg, args.BaseSha256);

        var (package, passwordUsed) = PackageGraphMapper.LoadPackageForEditing(
            state,
            canonicalRoot,
            resolvedPkg,
            args.SolutionSessionId,
            args.ProjectKey);

        var scripts = new ScriptBindingTracker(package);

        if (args.PackageProperties is not null)
        {
            PackageGraphMapper.ApplyPackageProperties(package, args.PackageProperties);
        }

        PackageGraphMapper.MergeGraphIntoPackage(
            package,
            args.Executables ?? [],
            args.PrecedenceConstraints ?? [],
            args.EventHandlers ?? []);

        // Fail closed on UserKey (DPAPI) or password-protected packages without an unlocked password — never downgrade to plaintext!
        if (package.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                "UserKey (DPAPI) encrypted packages cannot be saved in plaintext; change ProtectionLevel or save via Varia.SsisHost.");
        }

        string? effectivePassword = passwordUsed;
        if (SsisProjectInspector.RequiresPassword(package.ProtectionLevel))
        {
            if (string.IsNullOrEmpty(effectivePassword)
                && !string.IsNullOrWhiteSpace(args.SolutionSessionId)
                && !string.IsNullOrWhiteSpace(args.ProjectKey)
                && state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var cached))
            {
                effectivePassword = cached;
            }
            if (string.IsNullOrEmpty(effectivePassword))
            {
                throw new SsisCoreException(
                    SsisErrorCodes.InvalidPassword,
                    "Password-protected package requires an unlocked project session before saving.");
            }
        }

        // Preserve Mixed-Team <DTS:DesignTimeProperties> unless Clean-Git mode is explicitly requested.
        var saveMode = args.CleanGitMode == true ? DtsxSaveMode.CleanGit : DtsxSaveMode.MixedTeam;
        SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, package, args.ConfirmedPasswordRemoval);
        var xml = DtsxSerializer.Write(package, saveMode);

        if (SsisProjectInspector.RequiresPassword(package.ProtectionLevel))
        {
            xml = state.PasswordCrypto.EncryptPackageXml(xml, effectivePassword!.AsSpan(), package.ProtectionLevel);
        }

        PackageGraphMapper.WriteTextAtomic(canonicalRoot, resolvedPkg, xml);
        PackageGraphMapper.MoveScriptBindings(canonicalRoot, sidecarPath, scripts);

        var layoutSaved = false;
        if (args.Layout is not null)
        {
            var sidecar = PackageGraphMapper.FromLayoutDto(args.Layout);
            PackageGraphMapper.WriteSidecarPreservingUnknownSections(canonicalRoot, sidecarPath, sidecar);
            layoutSaved = true;
        }

        return new SsisStudioSavePackageGraphResult(
            Saved: true,
            LayoutSaved: layoutSaved,
            ExecutableCount: package.Executables.Count,
            ProtectionLevel: package.ProtectionLevel.ToString(),
            FileSha256: SsisFileRevisions.HashText(xml));
    }
}
