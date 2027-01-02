using System.Globalization;
using System.Xml.Linq;

namespace Varia.Ssis.Core;

public sealed class DtsxVariable
{
    public string DtsId { get; set; } = string.Empty;
    public string RefId { get; set; } = string.Empty;
    public required string ObjectName { get; set; }
    public string Namespace { get; set; } = "User";
    public string CreationName { get; set; } = string.Empty;
    public string? Expression { get; set; }
    public bool EvaluateAsExpression { get; set; }
    public bool ReadOnly { get; set; }
    public bool RaiseChangedEvent { get; set; }
    public int DataType { get; set; } = 8; // BSTR / String
    public string? DataSubType { get; set; }
    public string Value { get; set; } = string.Empty;
    public bool Sensitive { get; set; }
    public string? Salt { get; set; }
    public string? Iv { get; set; }
    public string? Algorithm { get; set; }
    public Dictionary<XName, string> UnknownValueAttributes { get; init; } = [];
    public XElement? RawEncryptedElement { get; set; }
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];

    /// <summary>The value is still encrypted, so neither the secret itself nor text to check against the type.</summary>
    public bool IsCiphertext => SsisCiphertext.Is(RawEncryptedElement, Salt, Iv, UnknownValueAttributes);
}

public sealed class DtsxPackageParameter
{
    public string DtsId { get; set; } = string.Empty;
    public string RefId { get; set; } = string.Empty;
    public required string ObjectName { get; set; }
    public string CreationName { get; set; } = string.Empty;
    public string? Description { get; set; }
    public int DataType { get; set; } = 8;
    public string? Value { get; set; }
    public bool Sensitive { get; set; }
    public bool Required { get; set; }
    public string? Salt { get; set; }
    public string? Iv { get; set; }
    public string? Algorithm { get; set; }
    public Dictionary<XName, string> UnknownValueAttributes { get; init; } = [];
    public XElement? RawEncryptedElement { get; set; }
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];
}

public sealed class DtsxPrecedenceConstraint
{
    public string DtsId { get; set; } = string.Empty;
    public string RefId { get; set; } = string.Empty;
    public string ObjectName { get; set; } = string.Empty;
    public string CreationName { get; set; } = string.Empty;
    public required string From { get; set; }
    public required string To { get; set; }
    public int? Value { get; set; }
    public int? EvalOp { get; set; }
    public string? Expression { get; set; }
    public bool? LogicalAnd { get; set; }
    public bool Disabled { get; set; }
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];
}

public sealed class DtsxEventHandler
{
    public string DtsId { get; set; } = string.Empty;
    public string RefId { get; set; } = string.Empty;
    public required string EventName { get; set; }
    public string CreationName { get; set; } = string.Empty;
    public string? EventId { get; set; }
    public bool Disabled { get; set; }
    public bool DelayValidation { get; set; }
    public List<DtsxVariable> Variables { get; init; } = [];
    public List<SsisPropertyExpression> PropertyExpressions { get; init; } = [];
    public List<DtsxExecutable> Executables { get; init; } = [];
    public List<DtsxPrecedenceConstraint> PrecedenceConstraints { get; init; } = [];
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];
}

public sealed class DtsxExecutable
{
    public string DtsId { get; set; } = string.Empty;
    public string RefId { get; set; } = string.Empty;
    public required string ObjectName { get; set; }
    public required string CreationName { get; set; }
    public string? ExecutableType { get; set; }
    public string? Description { get; set; }
    public bool Disabled { get; set; }
    public bool DelayValidation { get; set; }
    public List<DtsxVariable> Variables { get; init; } = [];
    public List<SsisPropertyExpression> PropertyExpressions { get; init; } = [];
    public List<DtsxExecutable> Executables { get; init; } = [];
    public List<DtsxPrecedenceConstraint> PrecedenceConstraints { get; init; } = [];
    public List<DtsxEventHandler> EventHandlers { get; init; } = [];
    public DtsxDataFlowPipeline? DataFlow { get; set; }
    /// <summary>Lossless raw <c>&lt;DTS:ObjectData&gt;</c> subtree for non-pipeline tasks (Execute SQL, Script Task, 3rd-party tasks).</summary>
    public XElement? RawObjectData { get; set; }
    /// <summary>Additional lossless sibling elements inside <c>&lt;DTS:ObjectData&gt;</c> alongside a parsed <c>&lt;pipeline&gt;</c>.</summary>
    public List<XElement> ExtraObjectDataElements { get; init; } = [];
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];
}

public sealed class DtsxPackage
{
    public string DtsId { get; set; } = string.Empty;
    public string RefId { get; set; } = "Package";
    public required string ObjectName { get; set; }
    public string CreationName { get; set; } = "Microsoft.Package";
    public string ExecutableType { get; set; } = "Microsoft.Package";
    public string? Description { get; set; }
    public int PackageFormatVersion { get; set; } = 8;
    public SsisProtectionLevel ProtectionLevel { get; set; } = SsisProtectionLevel.DontSaveSensitive;
    public int? VersionBuild { get; set; }
    public string? VersionGuid { get; set; }
    public string? CreatorName { get; set; }
    public string? CreatorComputerName { get; set; }
    public string? CreationDate { get; set; }
    public int? LocaleId { get; set; }
    public int? PackageType { get; set; }
    public bool DelayValidation { get; set; }
    public bool DisableEventHandlers { get; set; }
    public int? MaxConcurrentExecutables { get; set; }
    public List<DtsxPackageParameter> PackageParameters { get; init; } = [];
    public List<DtsxVariable> Variables { get; init; } = [];
    public List<ConnectionManagerDocument> ConnectionManagers { get; init; } = [];
    public List<SsisPropertyExpression> PropertyExpressions { get; init; } = [];
    public List<DtsxExecutable> Executables { get; init; } = [];
    public List<DtsxPrecedenceConstraint> PrecedenceConstraints { get; init; } = [];
    public List<DtsxEventHandler> EventHandlers { get; init; } = [];
    /// <summary>Exact <c>&lt;DTS:DesignTimeProperties&gt;</c> element preserved for Mixed-Team Mode and one-time sidecar seeding.</summary>
    public XElement? RawDesignTimeProperties { get; set; }
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];

    /// <summary>
    /// Strips all sensitive values (sensitive package parameters, connection manager passwords, encrypted elements)
    /// for <see cref="SsisProtectionLevel.DontSaveSensitive"/>.
    /// </summary>
    public void StripSensitive()
    {
        foreach (var param in PackageParameters)
        {
            if (param.Sensitive)
            {
                param.Value = null;
                param.Salt = null;
                param.Iv = null;
                param.Algorithm = null;
                param.UnknownValueAttributes.Clear();
                param.RawEncryptedElement = null;
            }
            DtsxDataFlowPipeline.StripSensitiveList(param.UnknownElements);
        }

        foreach (var variable in Variables)
        {
            StripSensitiveFromVariable(variable);
        }

        foreach (var conn in ConnectionManagers)
        {
            conn.StripSensitive();
        }

        foreach (var exec in Executables)
        {
            StripSensitiveFromExecutable(exec);
        }

        foreach (var handler in EventHandlers)
        {
            StripSensitiveFromEventHandler(handler);
        }

        DtsxDataFlowPipeline.StripSensitiveList(UnknownElements);
    }

    private static void StripSensitiveFromVariable(DtsxVariable variable)
    {
        if (variable.Sensitive)
        {
            variable.Value = string.Empty;
            variable.Salt = null;
            variable.Iv = null;
            variable.Algorithm = null;
            variable.UnknownValueAttributes.Clear();
            variable.RawEncryptedElement = null;
        }
        else if (variable.RawEncryptedElement is not null)
        {
            if (DtsxDataFlowPipeline.IsSensitiveRootElement(variable.RawEncryptedElement))
            {
                variable.RawEncryptedElement = null;
                variable.Value = string.Empty;
            }
            else
            {
                var cloned = new XElement(variable.RawEncryptedElement);
                ConnectionManagerDocument.StripSensitiveFromElement(cloned);
                variable.RawEncryptedElement = cloned;
            }
        }
        DtsxDataFlowPipeline.StripSensitiveList(variable.UnknownElements);
    }

    private static void StripSensitiveFromExecutable(DtsxExecutable executable)
    {
        foreach (var variable in executable.Variables)
        {
            StripSensitiveFromVariable(variable);
        }

        executable.DataFlow?.StripSensitive();

        if (executable.RawObjectData is not null)
        {
            ConnectionManagerDocument.StripSensitiveFromElement(executable.RawObjectData);
        }

        DtsxDataFlowPipeline.StripSensitiveList(executable.ExtraObjectDataElements);
        DtsxDataFlowPipeline.StripSensitiveList(executable.UnknownElements);

        foreach (var child in executable.Executables)
        {
            StripSensitiveFromExecutable(child);
        }

        foreach (var handler in executable.EventHandlers)
        {
            StripSensitiveFromEventHandler(handler);
        }
    }

    private static void StripSensitiveFromEventHandler(DtsxEventHandler handler)
    {
        foreach (var variable in handler.Variables)
        {
            StripSensitiveFromVariable(variable);
        }

        DtsxDataFlowPipeline.StripSensitiveList(handler.UnknownElements);

        foreach (var child in handler.Executables)
        {
            StripSensitiveFromExecutable(child);
        }
    }
}

public static class DtsxSerializer
{
    // Earlier Varia builds wrote the property label. SSIS reads only ISOLevel.
    // A native value wins even if the obsolete attribute occurs later in the file.
    private static void NormalizeIsolationLevel(Dictionary<XName, string> attributes)
    {
        if (attributes.Remove(SsisNamespaces.Dts + "IsolationLevel", out var legacy))
            attributes.TryAdd(SsisNamespaces.Dts + "ISOLevel", legacy);
    }

    public static DtsxPackage LoadFile(string rootPath, string packagePath, SsisXmlLimits? limits = null)
    {
        var doc = SsisXml.LoadFile(rootPath, packagePath, limits);
        return ParseDocument(doc);
    }

    public static DtsxPackage Parse(string xml, SsisXmlLimits? limits = null)
    {
        var doc = SsisXml.Parse(xml, limits);
        return ParseDocument(doc);
    }

    public static string Write(DtsxPackage package, DtsxSaveMode saveMode = DtsxSaveMode.CleanGit, bool? stripSensitive = null) =>
        Write(package, saveMode, stripSensitive, executionConnectionString: null);

    internal static string Write(DtsxPackage package, DtsxSaveMode saveMode, bool? stripSensitive,
        Func<ConnectionManagerDocument, string?>? executionConnectionString)
    {
        ArgumentNullException.ThrowIfNull(package);
        var shouldStrip = stripSensitive ?? (package.ProtectionLevel is SsisProtectionLevel.DontSaveSensitive or SsisProtectionLevel.ServerStorage);

        var root = new XElement(
            SsisNamespaces.Dts + "Executable",
            new XAttribute(XNamespace.Xmlns + "DTS", SsisNamespaces.Dts.NamespaceName));

        // Preserve any extra root namespace declarations first for deterministic canonical XML.
        foreach (var (name, value) in package.UnknownAttributes
            .Where(pair => pair.Key.Namespace == XNamespace.Xmlns)
            .OrderBy(pair => pair.Key.LocalName, StringComparer.Ordinal))
        {
            if (name != XNamespace.Xmlns + "DTS")
            {
                root.Add(new XAttribute(name, value));
            }
        }

        AddAttrIfPresent(root, SsisNamespaces.Dts + "refId", package.RefId);
        AddAttrIfPresent(root, SsisNamespaces.Dts + "CreationDate", package.CreationDate);
        AddAttrIfPresent(root, SsisNamespaces.Dts + "CreationName", package.CreationName);
        AddAttrIfPresent(root, SsisNamespaces.Dts + "CreatorComputerName", package.CreatorComputerName);
        AddAttrIfPresent(root, SsisNamespaces.Dts + "CreatorName", package.CreatorName);
        AddAttrIfPresent(root, SsisNamespaces.Dts + "Description", package.Description);
        AddAttrIfPresent(root, SsisNamespaces.Dts + "DTSID", package.DtsId);
        AddAttrIfPresent(root, SsisNamespaces.Dts + "ExecutableType", package.ExecutableType);
        if (package.LocaleId is not null) root.Add(new XAttribute(SsisNamespaces.Dts + "LocaleID", package.LocaleId.Value.ToString(CultureInfo.InvariantCulture)));
        AddAttrIfPresent(root, SsisNamespaces.Dts + "ObjectName", package.ObjectName);
        if (package.PackageType is not null) root.Add(new XAttribute(SsisNamespaces.Dts + "PackageType", package.PackageType.Value.ToString(CultureInfo.InvariantCulture)));
        root.Add(new XAttribute(SsisNamespaces.Dts + "ProtectionLevel", ((int)package.ProtectionLevel).ToString(CultureInfo.InvariantCulture)));
        if (package.VersionBuild is not null) root.Add(new XAttribute(SsisNamespaces.Dts + "VersionBuild", package.VersionBuild.Value.ToString(CultureInfo.InvariantCulture)));
        AddAttrIfPresent(root, SsisNamespaces.Dts + "VersionGUID", package.VersionGuid);
        if (package.DelayValidation) root.Add(new XAttribute(SsisNamespaces.Dts + "DelayValidation", "True"));
        if (package.DisableEventHandlers) root.Add(new XAttribute(SsisNamespaces.Dts + "DisableEventHandlers", "True"));
        if (package.MaxConcurrentExecutables is not null)
        {
            root.Add(new XAttribute(SsisNamespaces.Dts + "MaxConcurrentExecutables", package.MaxConcurrentExecutables.Value.ToString(CultureInfo.InvariantCulture)));
        }

        foreach (var (name, value) in package.UnknownAttributes
            .Where(pair => pair.Key.Namespace != XNamespace.Xmlns)
            .OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
        {
            root.Add(new XAttribute(name, value));
        }

        // PackageFormatVersion property element
        root.Add(new XElement(
            SsisNamespaces.Dts + "Property",
            new XAttribute(SsisNamespaces.Dts + "Name", "PackageFormatVersion"),
            package.PackageFormatVersion.ToString(CultureInfo.InvariantCulture)));

        foreach (var expr in package.PropertyExpressions)
        {
            root.Add(new XElement(
                SsisNamespaces.Dts + "PropertyExpression",
                new XAttribute(SsisNamespaces.Dts + "Name", expr.Name),
                expr.Expression));
        }

        if (package.ConnectionManagers.Count > 0)
        {
            var connsEl = new XElement(SsisNamespaces.Dts + "ConnectionManagers");
            foreach (var conn in package.ConnectionManagers)
            {
                connsEl.Add(ConnectionManagerSerializer.ToElement(conn, includeNamespaceDeclaration: false, shouldStrip,
                    executionConnectionString?.Invoke(conn)));
            }
            root.Add(connsEl);
        }

        if (package.PackageParameters.Count > 0)
        {
            var paramsEl = new XElement(SsisNamespaces.Dts + "PackageParameters");
            foreach (var param in package.PackageParameters)
            {
                paramsEl.Add(WritePackageParameter(param, shouldStrip));
            }
            root.Add(paramsEl);
        }

        if (package.Variables.Count > 0)
        {
            root.Add(WriteVariables(package.Variables, shouldStrip));
        }

        if (package.Executables.Count > 0)
        {
            var execsEl = new XElement(SsisNamespaces.Dts + "Executables");
            foreach (var exec in package.Executables)
            {
                execsEl.Add(WriteExecutable(exec, shouldStrip));
            }
            root.Add(execsEl);
        }

        if (package.PrecedenceConstraints.Count > 0)
        {
            root.Add(WritePrecedenceConstraints(package.PrecedenceConstraints));
        }

        if (package.EventHandlers.Count > 0)
        {
            root.Add(WriteEventHandlers(package.EventHandlers, shouldStrip));
        }

        foreach (var unknown in package.UnknownElements)
        {
            var cloned = new XElement(unknown);
            if (shouldStrip)
            {
                if (DtsxDataFlowPipeline.IsSensitiveRootElement(cloned)) continue;
                ConnectionManagerDocument.StripSensitiveFromElement(cloned);
            }
            root.Add(cloned);
        }

        if (saveMode == DtsxSaveMode.MixedTeam && package.RawDesignTimeProperties is not null)
        {
            root.Add(new XElement(package.RawDesignTimeProperties));
        }

        return SsisXml.WriteCanonical(SsisXml.CreateCanonicalDocument(root));
    }

    internal static DtsxPackage ParseDocument(XDocument doc)
    {
        var root = doc.Root;
        if (root is null || root.Name != SsisNamespaces.Dts + "Executable")
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Root element of .dtsx package must be <DTS:Executable>.");
        }

        var knownRootAttrs = new HashSet<XName>
        {
            XNamespace.Xmlns + "DTS",
            SsisNamespaces.Dts + "refId",
            SsisNamespaces.Dts + "CreationDate",
            SsisNamespaces.Dts + "CreationName",
            SsisNamespaces.Dts + "CreatorComputerName",
            SsisNamespaces.Dts + "CreatorName",
            SsisNamespaces.Dts + "Description",
            SsisNamespaces.Dts + "DTSID",
            SsisNamespaces.Dts + "ExecutableType",
            SsisNamespaces.Dts + "LocaleID",
            SsisNamespaces.Dts + "ObjectName",
            SsisNamespaces.Dts + "PackageType",
            SsisNamespaces.Dts + "ProtectionLevel",
            SsisNamespaces.Dts + "VersionBuild",
            SsisNamespaces.Dts + "VersionGUID",
            SsisNamespaces.Dts + "DelayValidation",
            SsisNamespaces.Dts + "DisableEventHandlers",
            SsisNamespaces.Dts + "MaxConcurrentExecutables",
        };

        var protectionLevel = SsisProtectionLevel.EncryptSensitiveWithUserKey;
        if (SsisEnumParsing.TryParseProtectionLevel(root.Attribute(SsisNamespaces.Dts + "ProtectionLevel")?.Value, out var parsedProt))
        {
            protectionLevel = parsedProt;
        }

        var package = new DtsxPackage
        {
            RefId = root.Attribute(SsisNamespaces.Dts + "refId")?.Value ?? "Package",
            CreationDate = root.Attribute(SsisNamespaces.Dts + "CreationDate")?.Value,
            CreationName = root.Attribute(SsisNamespaces.Dts + "CreationName")?.Value ?? "Microsoft.Package",
            CreatorComputerName = root.Attribute(SsisNamespaces.Dts + "CreatorComputerName")?.Value,
            CreatorName = root.Attribute(SsisNamespaces.Dts + "CreatorName")?.Value,
            Description = root.Attribute(SsisNamespaces.Dts + "Description")?.Value,
            DtsId = root.Attribute(SsisNamespaces.Dts + "DTSID")?.Value ?? string.Empty,
            ExecutableType = root.Attribute(SsisNamespaces.Dts + "ExecutableType")?.Value ?? "Microsoft.Package",
            LocaleId = TryParseInt(root.Attribute(SsisNamespaces.Dts + "LocaleID")?.Value),
            ObjectName = root.Attribute(SsisNamespaces.Dts + "ObjectName")?.Value ?? "Package",
            PackageType = TryParseInt(root.Attribute(SsisNamespaces.Dts + "PackageType")?.Value),
            ProtectionLevel = protectionLevel,
            VersionBuild = TryParseInt(root.Attribute(SsisNamespaces.Dts + "VersionBuild")?.Value),
            VersionGuid = root.Attribute(SsisNamespaces.Dts + "VersionGUID")?.Value,
            DelayValidation = ParseBool(root.Attribute(SsisNamespaces.Dts + "DelayValidation")?.Value),
            DisableEventHandlers = ParseBool(root.Attribute(SsisNamespaces.Dts + "DisableEventHandlers")?.Value),
            MaxConcurrentExecutables = TryParseInt(root.Attribute(SsisNamespaces.Dts + "MaxConcurrentExecutables")?.Value),
        };

        foreach (var attr in root.Attributes())
        {
            if (!knownRootAttrs.Contains(attr.Name))
            {
                package.UnknownAttributes[attr.Name] = attr.Value;
            }
        }
        NormalizeIsolationLevel(package.UnknownAttributes);

        foreach (var child in root.Elements())
        {
            if (child.Name == SsisNamespaces.Dts + "Property"
                && child.Attribute(SsisNamespaces.Dts + "Name")?.Value == "PackageFormatVersion")
            {
                if (int.TryParse(child.Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var fmtVersion))
                {
                    package.PackageFormatVersion = fmtVersion;
                }
            }
            else if (child.Name == SsisNamespaces.Dts + "PropertyExpression")
            {
                var name = child.Attribute(SsisNamespaces.Dts + "Name")?.Value ?? string.Empty;
                package.PropertyExpressions.Add(new SsisPropertyExpression(name, child.Value));
            }
            else if (child.Name == SsisNamespaces.Dts + "ConnectionManagers")
            {
                foreach (var connEl in child.Elements(SsisNamespaces.Dts + "ConnectionManager"))
                {
                    package.ConnectionManagers.Add(ConnectionManagerSerializer.ParseElement(connEl));
                }
            }
            else if (child.Name == SsisNamespaces.Dts + "PackageParameters")
            {
                foreach (var paramEl in child.Elements(SsisNamespaces.Dts + "PackageParameter"))
                {
                    package.PackageParameters.Add(ParsePackageParameter(paramEl));
                }
            }
            else if (child.Name == SsisNamespaces.Dts + "Variables")
            {
                ParseVariables(child, package.Variables);
            }
            else if (child.Name == SsisNamespaces.Dts + "Executables")
            {
                foreach (var execEl in child.Elements(SsisNamespaces.Dts + "Executable"))
                {
                    package.Executables.Add(ParseExecutable(execEl));
                }
            }
            else if (child.Name == SsisNamespaces.Dts + "PrecedenceConstraints")
            {
                ParsePrecedenceConstraints(child, package.PrecedenceConstraints);
            }
            else if (child.Name == SsisNamespaces.Dts + "EventHandlers")
            {
                ParseEventHandlers(child, package.EventHandlers);
            }
            else if (child.Name == SsisNamespaces.Dts + "DesignTimeProperties")
            {
                package.RawDesignTimeProperties = new XElement(child);
            }
            else
            {
                package.UnknownElements.Add(new XElement(child));
            }
        }

        return package;
    }

    internal static DtsxExecutable ParseExecutable(XElement el)
    {
        var knownAttrs = new HashSet<XName>
        {
            SsisNamespaces.Dts + "refId",
            SsisNamespaces.Dts + "CreationName",
            SsisNamespaces.Dts + "Description",
            SsisNamespaces.Dts + "DTSID",
            SsisNamespaces.Dts + "ExecutableType",
            SsisNamespaces.Dts + "ObjectName",
            SsisNamespaces.Dts + "Disabled",
            SsisNamespaces.Dts + "DelayValidation",
        };

        var exec = new DtsxExecutable
        {
            RefId = el.Attribute(SsisNamespaces.Dts + "refId")?.Value ?? string.Empty,
            CreationName = el.Attribute(SsisNamespaces.Dts + "CreationName")?.Value ?? string.Empty,
            Description = el.Attribute(SsisNamespaces.Dts + "Description")?.Value,
            DtsId = el.Attribute(SsisNamespaces.Dts + "DTSID")?.Value ?? string.Empty,
            ExecutableType = el.Attribute(SsisNamespaces.Dts + "ExecutableType")?.Value,
            ObjectName = el.Attribute(SsisNamespaces.Dts + "ObjectName")?.Value ?? string.Empty,
            Disabled = ParseBool(el.Attribute(SsisNamespaces.Dts + "Disabled")?.Value),
            DelayValidation = ParseBool(el.Attribute(SsisNamespaces.Dts + "DelayValidation")?.Value),
        };

        foreach (var attr in el.Attributes())
        {
            if (!knownAttrs.Contains(attr.Name))
            {
                exec.UnknownAttributes[attr.Name] = attr.Value;
            }
        }
        NormalizeIsolationLevel(exec.UnknownAttributes);

        foreach (var child in el.Elements())
        {
            if (child.Name == SsisNamespaces.Dts + "Variables")
            {
                ParseVariables(child, exec.Variables);
            }
            else if (child.Name == SsisNamespaces.Dts + "PropertyExpression")
            {
                var name = child.Attribute(SsisNamespaces.Dts + "Name")?.Value ?? string.Empty;
                exec.PropertyExpressions.Add(new SsisPropertyExpression(name, child.Value));
            }
            else if (child.Name == SsisNamespaces.Dts + "Executables")
            {
                foreach (var nested in child.Elements(SsisNamespaces.Dts + "Executable"))
                {
                    exec.Executables.Add(ParseExecutable(nested));
                }
            }
            else if (child.Name == SsisNamespaces.Dts + "PrecedenceConstraints")
            {
                ParsePrecedenceConstraints(child, exec.PrecedenceConstraints);
            }
            else if (child.Name == SsisNamespaces.Dts + "EventHandlers")
            {
                ParseEventHandlers(child, exec.EventHandlers);
            }
            else if (child.Name == SsisNamespaces.Dts + "ObjectData")
            {
                var pipelineEl = child.Elements().FirstOrDefault(e => e.Name.LocalName == "pipeline");
                if (pipelineEl is not null)
                {
                    exec.DataFlow = DtsxDataFlowPipeline.Parse(pipelineEl);
                    foreach (var sibling in child.Elements())
                    {
                        if (!ReferenceEquals(sibling, pipelineEl))
                        {
                            exec.ExtraObjectDataElements.Add(new XElement(sibling));
                        }
                    }
                }
                else
                {
                    exec.RawObjectData = new XElement(child);
                }
            }
            else
            {
                exec.UnknownElements.Add(new XElement(child));
            }
        }

        return exec;
    }

    internal static XElement WriteExecutable(DtsxExecutable exec, bool stripSensitive)
    {
        var el = new XElement(SsisNamespaces.Dts + "Executable");
        AddAttrIfPresent(el, SsisNamespaces.Dts + "refId", exec.RefId);
        AddAttrIfPresent(el, SsisNamespaces.Dts + "CreationName", exec.CreationName);
        AddAttrIfPresent(el, SsisNamespaces.Dts + "Description", exec.Description);
        AddAttrIfPresent(el, SsisNamespaces.Dts + "DTSID", exec.DtsId);
        AddAttrIfPresent(el, SsisNamespaces.Dts + "ExecutableType", exec.ExecutableType);
        AddAttrIfPresent(el, SsisNamespaces.Dts + "ObjectName", exec.ObjectName);
        if (exec.Disabled) el.Add(new XAttribute(SsisNamespaces.Dts + "Disabled", "True"));
        if (exec.DelayValidation) el.Add(new XAttribute(SsisNamespaces.Dts + "DelayValidation", "True"));

        foreach (var (name, value) in exec.UnknownAttributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
        {
            el.Add(new XAttribute(name, value));
        }

        foreach (var expr in exec.PropertyExpressions)
        {
            el.Add(new XElement(
                SsisNamespaces.Dts + "PropertyExpression",
                new XAttribute(SsisNamespaces.Dts + "Name", expr.Name),
                expr.Expression));
        }

        if (exec.Variables.Count > 0)
        {
            el.Add(WriteVariables(exec.Variables, stripSensitive));
        }

        if (exec.Executables.Count > 0)
        {
            var nestedEl = new XElement(SsisNamespaces.Dts + "Executables");
            foreach (var child in exec.Executables)
            {
                nestedEl.Add(WriteExecutable(child, stripSensitive));
            }
            el.Add(nestedEl);
        }

        if (exec.PrecedenceConstraints.Count > 0)
        {
            el.Add(WritePrecedenceConstraints(exec.PrecedenceConstraints));
        }

        if (exec.EventHandlers.Count > 0)
        {
            el.Add(WriteEventHandlers(exec.EventHandlers, stripSensitive));
        }

        if (exec.DataFlow is not null)
        {
            var objData = new XElement(SsisNamespaces.Dts + "ObjectData", exec.DataFlow.ToElement(stripSensitive));
            foreach (var extra in exec.ExtraObjectDataElements)
            {
                var clonedExtra = new XElement(extra);
                if (stripSensitive)
                {
                    if (DtsxDataFlowPipeline.IsSensitiveRootElement(clonedExtra)) continue;
                    ConnectionManagerDocument.StripSensitiveFromElement(clonedExtra);
                }
                objData.Add(clonedExtra);
            }
            el.Add(objData);
        }
        else if (exec.RawObjectData is not null)
        {
            var cloned = new XElement(exec.RawObjectData);
            if (stripSensitive)
            {
                ConnectionManagerDocument.StripSensitiveFromElement(cloned);
            }
            el.Add(cloned);
        }

        foreach (var unknown in exec.UnknownElements)
        {
            var cloned = new XElement(unknown);
            if (stripSensitive)
            {
                if (DtsxDataFlowPipeline.IsSensitiveRootElement(cloned)) continue;
                ConnectionManagerDocument.StripSensitiveFromElement(cloned);
            }
            el.Add(cloned);
        }

        return el;
    }

    private static DtsxPackageParameter ParsePackageParameter(XElement el)
    {
        var knownAttrs = new HashSet<XName>
        {
            SsisNamespaces.Dts + "refId",
            SsisNamespaces.Dts + "CreationName",
            SsisNamespaces.Dts + "DataType",
            SsisNamespaces.Dts + "Description",
            SsisNamespaces.Dts + "DTSID",
            SsisNamespaces.Dts + "ObjectName",
            SsisNamespaces.Dts + "Required",
            SsisNamespaces.Dts + "Sensitive",
        };

        var param = new DtsxPackageParameter
        {
            RefId = el.Attribute(SsisNamespaces.Dts + "refId")?.Value ?? string.Empty,
            CreationName = el.Attribute(SsisNamespaces.Dts + "CreationName")?.Value ?? string.Empty,
            DataType = TryParseInt(el.Attribute(SsisNamespaces.Dts + "DataType")?.Value) ?? 8,
            Description = el.Attribute(SsisNamespaces.Dts + "Description")?.Value,
            DtsId = el.Attribute(SsisNamespaces.Dts + "DTSID")?.Value ?? string.Empty,
            ObjectName = el.Attribute(SsisNamespaces.Dts + "ObjectName")?.Value ?? string.Empty,
            Required = ParseBool(el.Attribute(SsisNamespaces.Dts + "Required")?.Value),
            Sensitive = ParseBool(el.Attribute(SsisNamespaces.Dts + "Sensitive")?.Value),
        };

        foreach (var attr in el.Attributes())
        {
            if (!knownAttrs.Contains(attr.Name))
            {
                param.UnknownAttributes[attr.Name] = attr.Value;
            }
        }

        foreach (var child in el.Elements())
        {
            if (child.Name == SsisNamespaces.Dts + "Property"
                && child.Attribute(SsisNamespaces.Dts + "Name")?.Value == "ParameterValue")
            {
                if (ParseBool(child.Attribute(SsisNamespaces.Dts + "Sensitive")?.Value))
                {
                    param.Sensitive = true;
                }
                param.Salt = child.Attribute(SsisNamespaces.Dts + "Salt")?.Value
                    ?? child.Attributes().FirstOrDefault(a => a.Name.LocalName == "Salt")?.Value;
                param.Iv = child.Attribute(SsisNamespaces.Dts + "IV")?.Value
                    ?? child.Attributes().FirstOrDefault(a => a.Name.LocalName == "IV")?.Value;
                param.Algorithm = child.Attribute(SsisNamespaces.Dts + "Algorithm")?.Value
                    ?? child.Attributes().FirstOrDefault(a => a.Name.LocalName == "Algorithm")?.Value;
                foreach (var attr in child.Attributes())
                {
                    if (attr.IsNamespaceDeclaration) continue;
                    if (attr.Name.LocalName is "Name" or "DataType" or "Sensitive" or "Salt" or "IV" or "Algorithm") continue;
                    param.UnknownValueAttributes[attr.Name] = attr.Value;
                }
                var nested = child.Elements().FirstOrDefault();
                if (nested is not null)
                {
                    param.RawEncryptedElement = new XElement(nested);
                }
                else
                {
                    param.Value = child.Value;
                }
            }
            else
            {
                param.UnknownElements.Add(new XElement(child));
            }
        }

        return param;
    }

    private static XElement WritePackageParameter(DtsxPackageParameter param, bool stripSensitive)
    {
        var el = new XElement(SsisNamespaces.Dts + "PackageParameter");
        AddAttrIfPresent(el, SsisNamespaces.Dts + "refId", param.RefId);
        if (!string.IsNullOrEmpty(param.CreationName)) el.Add(new XAttribute(SsisNamespaces.Dts + "CreationName", param.CreationName));
        el.Add(new XAttribute(SsisNamespaces.Dts + "DataType", param.DataType.ToString(CultureInfo.InvariantCulture)));
        AddAttrIfPresent(el, SsisNamespaces.Dts + "Description", param.Description);
        AddAttrIfPresent(el, SsisNamespaces.Dts + "DTSID", param.DtsId);
        el.Add(new XAttribute(SsisNamespaces.Dts + "ObjectName", param.ObjectName));
        if (param.Required) el.Add(new XAttribute(SsisNamespaces.Dts + "Required", "True"));
        if (param.Sensitive) el.Add(new XAttribute(SsisNamespaces.Dts + "Sensitive", "True"));

        foreach (var (name, value) in param.UnknownAttributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
        {
            el.Add(new XAttribute(name, value));
        }

        var valueProp = new XElement(
            SsisNamespaces.Dts + "Property",
            new XAttribute(SsisNamespaces.Dts + "DataType", param.DataType.ToString(CultureInfo.InvariantCulture)),
            new XAttribute(SsisNamespaces.Dts + "Name", "ParameterValue"));

        if (param.Sensitive && stripSensitive)
        {
            // DontSaveSensitive: leave ParameterValue empty.
        }
        else if (param.Sensitive)
        {
            var hasPayload = !string.IsNullOrEmpty(param.Value)
                || param.RawEncryptedElement is not null
                || !string.IsNullOrEmpty(param.Salt)
                || !string.IsNullOrEmpty(param.Iv)
                || !string.IsNullOrEmpty(param.Algorithm);
            if (hasPayload)
            {
                valueProp.Add(new XAttribute(SsisNamespaces.Dts + "Sensitive", "1"));
                if (!string.IsNullOrEmpty(param.Salt)) valueProp.Add(new XAttribute(SsisNamespaces.Dts + "Salt", param.Salt));
                if (!string.IsNullOrEmpty(param.Iv)) valueProp.Add(new XAttribute(SsisNamespaces.Dts + "IV", param.Iv));
                if (!string.IsNullOrEmpty(param.Algorithm)) valueProp.Add(new XAttribute(SsisNamespaces.Dts + "Algorithm", param.Algorithm));
                foreach (var (attrName, attrVal) in param.UnknownValueAttributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
                {
                    if (valueProp.Attribute(attrName) is null) valueProp.Add(new XAttribute(attrName, attrVal));
                }
                if (param.RawEncryptedElement is not null)
                {
                    valueProp.Add(new XElement(param.RawEncryptedElement));
                }
                else if (param.Value is not null)
                {
                    valueProp.Value = param.Value;
                }
            }
        }
        else
        {
            foreach (var (attrName, attrVal) in param.UnknownValueAttributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
            {
                if (valueProp.Attribute(attrName) is null) valueProp.Add(new XAttribute(attrName, attrVal));
            }
            if (param.Value is not null)
            {
                valueProp.Value = param.Value;
            }
        }

        el.Add(valueProp);

        foreach (var unknown in param.UnknownElements)
        {
            var cloned = new XElement(unknown);
            if (stripSensitive)
            {
                if (DtsxDataFlowPipeline.IsSensitiveRootElement(cloned)) continue;
                ConnectionManagerDocument.StripSensitiveFromElement(cloned);
            }
            el.Add(cloned);
        }

        return el;
    }

    private static void ParseVariables(XElement container, List<DtsxVariable> destination)
    {
        var knownAttrs = new HashSet<XName>
        {
            SsisNamespaces.Dts + "refId",
            SsisNamespaces.Dts + "CreationName",
            SsisNamespaces.Dts + "DTSID",
            SsisNamespaces.Dts + "Namespace",
            SsisNamespaces.Dts + "ObjectName",
            SsisNamespaces.Dts + "Expression",
            SsisNamespaces.Dts + "EvaluateAsExpression",
            SsisNamespaces.Dts + "ReadOnly",
            SsisNamespaces.Dts + "RaiseChangedEvent",
            SsisNamespaces.Dts + "Sensitive",
        };

        foreach (var varEl in container.Elements(SsisNamespaces.Dts + "Variable"))
        {
            var variable = new DtsxVariable
            {
                RefId = varEl.Attribute(SsisNamespaces.Dts + "refId")?.Value ?? string.Empty,
                CreationName = varEl.Attribute(SsisNamespaces.Dts + "CreationName")?.Value ?? string.Empty,
                DtsId = varEl.Attribute(SsisNamespaces.Dts + "DTSID")?.Value ?? string.Empty,
                Namespace = varEl.Attribute(SsisNamespaces.Dts + "Namespace")?.Value ?? "User",
                ObjectName = varEl.Attribute(SsisNamespaces.Dts + "ObjectName")?.Value ?? string.Empty,
                Expression = varEl.Attribute(SsisNamespaces.Dts + "Expression")?.Value,
                EvaluateAsExpression = ParseBool(varEl.Attribute(SsisNamespaces.Dts + "EvaluateAsExpression")?.Value),
                ReadOnly = ParseBool(varEl.Attribute(SsisNamespaces.Dts + "ReadOnly")?.Value),
                RaiseChangedEvent = ParseBool(varEl.Attribute(SsisNamespaces.Dts + "RaiseChangedEvent")?.Value),
                Sensitive = ParseBool(varEl.Attribute(SsisNamespaces.Dts + "Sensitive")?.Value),
            };

            foreach (var attr in varEl.Attributes())
            {
                if (!knownAttrs.Contains(attr.Name))
                {
                    variable.UnknownAttributes[attr.Name] = attr.Value;
                }
            }

            foreach (var child in varEl.Elements())
            {
                if (child.Name == SsisNamespaces.Dts + "VariableValue")
                {
                    variable.DataType = TryParseInt(child.Attribute(SsisNamespaces.Dts + "DataType")?.Value) ?? 8;
                    variable.DataSubType = child.Attribute(SsisNamespaces.Dts + "DataSubType")?.Value;
                    if (ParseBool(child.Attribute(SsisNamespaces.Dts + "Sensitive")?.Value))
                    {
                        variable.Sensitive = true;
                    }
                    variable.Salt = child.Attribute(SsisNamespaces.Dts + "Salt")?.Value
                        ?? child.Attributes().FirstOrDefault(a => a.Name.LocalName == "Salt")?.Value;
                    variable.Iv = child.Attribute(SsisNamespaces.Dts + "IV")?.Value
                        ?? child.Attributes().FirstOrDefault(a => a.Name.LocalName == "IV")?.Value;
                    variable.Algorithm = child.Attribute(SsisNamespaces.Dts + "Algorithm")?.Value
                        ?? child.Attributes().FirstOrDefault(a => a.Name.LocalName == "Algorithm")?.Value;
                    foreach (var attr in child.Attributes())
                    {
                        if (attr.IsNamespaceDeclaration) continue;
                        if (attr.Name.LocalName is "DataType" or "DataSubType" or "Sensitive" or "Salt" or "IV" or "Algorithm") continue;
                        variable.UnknownValueAttributes[attr.Name] = attr.Value;
                    }
                    var nestedEncrypted = child.Elements().FirstOrDefault();
                    if (nestedEncrypted is not null)
                    {
                        variable.RawEncryptedElement = new XElement(nestedEncrypted);
                    }
                    else
                    {
                        variable.Value = child.Value;
                    }
                }
                else
                {
                    variable.UnknownElements.Add(new XElement(child));
                }
            }

            destination.Add(variable);
        }
    }

    // SSIS saves a new Object variable as a serialized System.Object. An empty text node
    // cannot be loaded. Construct the fixed envelope without deserializing any package data.
    private static XElement EmptyObjectEnvelope()
    {
        XNamespace soap = "http://schemas.xmlsoap.org/soap/envelope/";
        XNamespace xsd = "http://www.w3.org/2001/XMLSchema";
        const string encoding = "http://schemas.xmlsoap.org/soap/encoding/";
        return new XElement(soap + "Envelope",
            new XAttribute(XNamespace.Xmlns + "clr", "http://schemas.microsoft.com/soap/encoding/clr/1.0"),
            new XAttribute(XNamespace.Xmlns + "SOAP-ENC", encoding),
            new XAttribute(XNamespace.Xmlns + "SOAP-ENV", soap.NamespaceName),
            new XAttribute(XNamespace.Xmlns + "xsd", xsd.NamespaceName),
            new XAttribute(XNamespace.Xmlns + "xsi", "http://www.w3.org/2001/XMLSchema-instance"),
            new XAttribute(soap + "encodingStyle", encoding),
            new XElement(soap + "Body", new XElement(xsd + "anyType", new XAttribute("id", "ref-1"), string.Empty)));
    }

    private static XElement WriteVariables(List<DtsxVariable> variables, bool stripSensitive)
    {
        var container = new XElement(SsisNamespaces.Dts + "Variables");
        foreach (var v in variables)
        {
            var el = new XElement(SsisNamespaces.Dts + "Variable");
            AddAttrIfPresent(el, SsisNamespaces.Dts + "refId", v.RefId);
            if (!string.IsNullOrEmpty(v.CreationName)) el.Add(new XAttribute(SsisNamespaces.Dts + "CreationName", v.CreationName));
            AddAttrIfPresent(el, SsisNamespaces.Dts + "DTSID", v.DtsId);
            if (v.EvaluateAsExpression) el.Add(new XAttribute(SsisNamespaces.Dts + "EvaluateAsExpression", "True"));
            AddAttrIfPresent(el, SsisNamespaces.Dts + "Expression", v.Expression);
            el.Add(new XAttribute(SsisNamespaces.Dts + "Namespace", v.Namespace));
            el.Add(new XAttribute(SsisNamespaces.Dts + "ObjectName", v.ObjectName));
            if (v.RaiseChangedEvent) el.Add(new XAttribute(SsisNamespaces.Dts + "RaiseChangedEvent", "True"));
            if (v.ReadOnly) el.Add(new XAttribute(SsisNamespaces.Dts + "ReadOnly", "True"));
            if (v.Sensitive) el.Add(new XAttribute(SsisNamespaces.Dts + "Sensitive", "True"));

            foreach (var (name, value) in v.UnknownAttributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
            {
                el.Add(new XAttribute(name, value));
            }

            var valueEl = new XElement(
                SsisNamespaces.Dts + "VariableValue",
                new XAttribute(SsisNamespaces.Dts + "DataType", v.DataType.ToString(CultureInfo.InvariantCulture)));
            // Decide from the value left after stripping, as StripSensitiveFromVariable does.
            // An unmarked encrypted payload can be removed even if the variable isn't sensitive.
            var stripPayload = stripSensitive && !v.Sensitive && v.RawEncryptedElement is not null
                && DtsxDataFlowPipeline.IsSensitiveRootElement(v.RawEncryptedElement);
            var rawPayload = stripPayload ? null : v.RawEncryptedElement;
            var plainValue = stripPayload ? string.Empty : v.Value;
            var emptyObject = v.DataType == 13 && !v.Sensitive && rawPayload is null && string.IsNullOrEmpty(plainValue)
                && !SsisCiphertext.Is(rawPayload, v.Salt, v.Iv, v.UnknownValueAttributes)
                && v.DataSubType is null or "" or "ManagedSerializable";
            var subType = emptyObject ? "ManagedSerializable" : v.DataSubType;
            if (!string.IsNullOrEmpty(subType))
            {
                valueEl.Add(new XAttribute(SsisNamespaces.Dts + "DataSubType", subType));
            }

            if (v.Sensitive && stripSensitive)
            {
                // DontSaveSensitive: leave VariableValue empty with no Salt/IV or encrypted payload.
            }
            else if (v.Sensitive)
            {
                var hasPayload = !string.IsNullOrEmpty(v.Value)
                    || v.RawEncryptedElement is not null
                    || !string.IsNullOrEmpty(v.Salt)
                    || !string.IsNullOrEmpty(v.Iv)
                    || !string.IsNullOrEmpty(v.Algorithm);
                if (hasPayload)
                {
                    valueEl.Add(new XAttribute(SsisNamespaces.Dts + "Sensitive", "1"));
                    if (!string.IsNullOrEmpty(v.Salt)) valueEl.Add(new XAttribute(SsisNamespaces.Dts + "Salt", v.Salt));
                    if (!string.IsNullOrEmpty(v.Iv)) valueEl.Add(new XAttribute(SsisNamespaces.Dts + "IV", v.Iv));
                    if (!string.IsNullOrEmpty(v.Algorithm)) valueEl.Add(new XAttribute(SsisNamespaces.Dts + "Algorithm", v.Algorithm));
                    foreach (var (attrName, attrVal) in v.UnknownValueAttributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
                    {
                        if (valueEl.Attribute(attrName) is null) valueEl.Add(new XAttribute(attrName, attrVal));
                    }
                    if (v.RawEncryptedElement is not null)
                    {
                        valueEl.Add(new XElement(v.RawEncryptedElement));
                    }
                    else
                    {
                        valueEl.Value = v.Value;
                    }
                }
            }
            else
            {
                foreach (var (attrName, attrVal) in v.UnknownValueAttributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
                {
                    if (valueEl.Attribute(attrName) is null) valueEl.Add(new XAttribute(attrName, attrVal));
                }
                if (rawPayload is not null)
                {
                    var cloned = new XElement(rawPayload);
                    if (stripSensitive) ConnectionManagerDocument.StripSensitiveFromElement(cloned);
                    valueEl.Add(cloned);
                }
                else if (emptyObject) valueEl.Add(EmptyObjectEnvelope());
                else valueEl.Value = plainValue;
            }

            el.Add(valueEl);

            foreach (var unknown in v.UnknownElements)
            {
                var cloned = new XElement(unknown);
                if (stripSensitive)
                {
                    if (DtsxDataFlowPipeline.IsSensitiveRootElement(cloned)) continue;
                    ConnectionManagerDocument.StripSensitiveFromElement(cloned);
                }
                el.Add(cloned);
            }

            container.Add(el);
        }
        return container;
    }

    internal static void ParsePrecedenceConstraints(XElement container, List<DtsxPrecedenceConstraint> destination)
    {
        var knownAttrs = new HashSet<XName>
        {
            SsisNamespaces.Dts + "refId",
            SsisNamespaces.Dts + "CreationName",
            SsisNamespaces.Dts + "DTSID",
            SsisNamespaces.Dts + "ObjectName",
            SsisNamespaces.Dts + "From",
            SsisNamespaces.Dts + "To",
            SsisNamespaces.Dts + "Value",
            SsisNamespaces.Dts + "EvalOp",
            SsisNamespaces.Dts + "Expression",
            SsisNamespaces.Dts + "LogicalAnd",
            SsisNamespaces.Dts + "Disabled",
        };

        foreach (var pcEl in container.Elements(SsisNamespaces.Dts + "PrecedenceConstraint"))
        {
            var pc = new DtsxPrecedenceConstraint
            {
                RefId = pcEl.Attribute(SsisNamespaces.Dts + "refId")?.Value ?? string.Empty,
                CreationName = pcEl.Attribute(SsisNamespaces.Dts + "CreationName")?.Value ?? string.Empty,
                DtsId = pcEl.Attribute(SsisNamespaces.Dts + "DTSID")?.Value ?? string.Empty,
                ObjectName = pcEl.Attribute(SsisNamespaces.Dts + "ObjectName")?.Value ?? string.Empty,
                From = pcEl.Attribute(SsisNamespaces.Dts + "From")?.Value ?? string.Empty,
                To = pcEl.Attribute(SsisNamespaces.Dts + "To")?.Value ?? string.Empty,
                Value = TryParseInt(pcEl.Attribute(SsisNamespaces.Dts + "Value")?.Value),
                EvalOp = TryParseInt(pcEl.Attribute(SsisNamespaces.Dts + "EvalOp")?.Value),
                Expression = pcEl.Attribute(SsisNamespaces.Dts + "Expression")?.Value,
                LogicalAnd = TryParseNullableBool(pcEl.Attribute(SsisNamespaces.Dts + "LogicalAnd")?.Value),
                Disabled = ParseBool(pcEl.Attribute(SsisNamespaces.Dts + "Disabled")?.Value),
            };

            foreach (var attr in pcEl.Attributes())
            {
                if (!knownAttrs.Contains(attr.Name))
                {
                    pc.UnknownAttributes[attr.Name] = attr.Value;
                }
            }

            foreach (var child in pcEl.Elements())
            {
                pc.UnknownElements.Add(new XElement(child));
            }

            destination.Add(pc);
        }
    }

    internal static XElement WritePrecedenceConstraints(List<DtsxPrecedenceConstraint> constraints)
    {
        var container = new XElement(SsisNamespaces.Dts + "PrecedenceConstraints");
        foreach (var pc in constraints)
        {
            var el = new XElement(SsisNamespaces.Dts + "PrecedenceConstraint");
            AddAttrIfPresent(el, SsisNamespaces.Dts + "refId", pc.RefId);
            if (!string.IsNullOrEmpty(pc.CreationName)) el.Add(new XAttribute(SsisNamespaces.Dts + "CreationName", pc.CreationName));
            AddAttrIfPresent(el, SsisNamespaces.Dts + "DTSID", pc.DtsId);
            if (pc.EvalOp is not null) el.Add(new XAttribute(SsisNamespaces.Dts + "EvalOp", pc.EvalOp.Value.ToString(CultureInfo.InvariantCulture)));
            AddAttrIfPresent(el, SsisNamespaces.Dts + "Expression", pc.Expression);
            el.Add(new XAttribute(SsisNamespaces.Dts + "From", pc.From));
            if (pc.LogicalAnd is not null) el.Add(new XAttribute(SsisNamespaces.Dts + "LogicalAnd", pc.LogicalAnd.Value ? "True" : "False"));
            AddAttrIfPresent(el, SsisNamespaces.Dts + "ObjectName", pc.ObjectName);
            el.Add(new XAttribute(SsisNamespaces.Dts + "To", pc.To));
            if (pc.Value is not null) el.Add(new XAttribute(SsisNamespaces.Dts + "Value", pc.Value.Value.ToString(CultureInfo.InvariantCulture)));
            if (pc.Disabled) el.Add(new XAttribute(SsisNamespaces.Dts + "Disabled", "True"));

            foreach (var (name, value) in pc.UnknownAttributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
            {
                el.Add(new XAttribute(name, value));
            }

            foreach (var unknown in pc.UnknownElements)
            {
                el.Add(new XElement(unknown));
            }

            container.Add(el);
        }
        return container;
    }

    private static void ParseEventHandlers(XElement container, List<DtsxEventHandler> destination)
    {
        var knownAttrs = new HashSet<XName>
        {
            SsisNamespaces.Dts + "refId",
            SsisNamespaces.Dts + "CreationName",
            SsisNamespaces.Dts + "DTSID",
            SsisNamespaces.Dts + "EventID",
            SsisNamespaces.Dts + "EventName",
            SsisNamespaces.Dts + "Disabled",
            SsisNamespaces.Dts + "DelayValidation",
        };

        foreach (var ehEl in container.Elements(SsisNamespaces.Dts + "EventHandler"))
        {
            var handler = new DtsxEventHandler
            {
                RefId = ehEl.Attribute(SsisNamespaces.Dts + "refId")?.Value ?? string.Empty,
                CreationName = ehEl.Attribute(SsisNamespaces.Dts + "CreationName")?.Value ?? string.Empty,
                DtsId = ehEl.Attribute(SsisNamespaces.Dts + "DTSID")?.Value ?? string.Empty,
                EventId = ehEl.Attribute(SsisNamespaces.Dts + "EventID")?.Value,
                EventName = ehEl.Attribute(SsisNamespaces.Dts + "EventName")?.Value ?? string.Empty,
                Disabled = ParseBool(ehEl.Attribute(SsisNamespaces.Dts + "Disabled")?.Value),
                DelayValidation = ParseBool(ehEl.Attribute(SsisNamespaces.Dts + "DelayValidation")?.Value),
            };

            foreach (var attr in ehEl.Attributes())
            {
                if (!knownAttrs.Contains(attr.Name))
                {
                    handler.UnknownAttributes[attr.Name] = attr.Value;
                }
            }
            NormalizeIsolationLevel(handler.UnknownAttributes);

            foreach (var child in ehEl.Elements())
            {
                if (child.Name == SsisNamespaces.Dts + "Variables")
                {
                    ParseVariables(child, handler.Variables);
                }
                else if (child.Name == SsisNamespaces.Dts + "PropertyExpression")
                {
                    var name = child.Attribute(SsisNamespaces.Dts + "Name")?.Value ?? string.Empty;
                    handler.PropertyExpressions.Add(new SsisPropertyExpression(name, child.Value));
                }
                else if (child.Name == SsisNamespaces.Dts + "Executables")
                {
                    foreach (var execEl in child.Elements(SsisNamespaces.Dts + "Executable"))
                    {
                        handler.Executables.Add(ParseExecutable(execEl));
                    }
                }
                else if (child.Name == SsisNamespaces.Dts + "PrecedenceConstraints")
                {
                    ParsePrecedenceConstraints(child, handler.PrecedenceConstraints);
                }
                else
                {
                    handler.UnknownElements.Add(new XElement(child));
                }
            }

            destination.Add(handler);
        }
    }

    private static XElement WriteEventHandlers(List<DtsxEventHandler> handlers, bool stripSensitive)
    {
        var container = new XElement(SsisNamespaces.Dts + "EventHandlers");
        foreach (var handler in handlers)
        {
            var el = new XElement(SsisNamespaces.Dts + "EventHandler");
            AddAttrIfPresent(el, SsisNamespaces.Dts + "refId", handler.RefId);
            if (!string.IsNullOrEmpty(handler.CreationName)) el.Add(new XAttribute(SsisNamespaces.Dts + "CreationName", handler.CreationName));
            AddAttrIfPresent(el, SsisNamespaces.Dts + "DTSID", handler.DtsId);
            AddAttrIfPresent(el, SsisNamespaces.Dts + "EventID", handler.EventId);
            el.Add(new XAttribute(SsisNamespaces.Dts + "EventName", handler.EventName));
            if (handler.Disabled) el.Add(new XAttribute(SsisNamespaces.Dts + "Disabled", "True"));
            if (handler.DelayValidation) el.Add(new XAttribute(SsisNamespaces.Dts + "DelayValidation", "True"));

            foreach (var (name, value) in handler.UnknownAttributes.OrderBy(pair => pair.Key.ToString(), StringComparer.Ordinal))
            {
                el.Add(new XAttribute(name, value));
            }

            foreach (var expr in handler.PropertyExpressions)
            {
                el.Add(new XElement(
                    SsisNamespaces.Dts + "PropertyExpression",
                    new XAttribute(SsisNamespaces.Dts + "Name", expr.Name),
                    expr.Expression));
            }

            if (handler.Variables.Count > 0)
            {
                el.Add(WriteVariables(handler.Variables, stripSensitive));
            }

            if (handler.Executables.Count > 0)
            {
                var execsEl = new XElement(SsisNamespaces.Dts + "Executables");
                foreach (var exec in handler.Executables)
                {
                    execsEl.Add(WriteExecutable(exec, stripSensitive));
                }
                el.Add(execsEl);
            }

            if (handler.PrecedenceConstraints.Count > 0)
            {
                el.Add(WritePrecedenceConstraints(handler.PrecedenceConstraints));
            }

            foreach (var unknown in handler.UnknownElements)
            {
                var cloned = new XElement(unknown);
                if (stripSensitive)
                {
                    if (DtsxDataFlowPipeline.IsSensitiveRootElement(cloned)) continue;
                    ConnectionManagerDocument.StripSensitiveFromElement(cloned);
                }
                el.Add(cloned);
            }

            container.Add(el);
        }
        return container;
    }

    private static void AddAttrIfPresent(XElement element, XName name, string? value)
    {
        if (!string.IsNullOrEmpty(value))
        {
            element.Add(new XAttribute(name, value));
        }
    }

    private static int? TryParseInt(string? value) =>
        int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;

    private static bool ParseBool(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        var trimmed = value.Trim();
        return trimmed.Equals("True", StringComparison.OrdinalIgnoreCase) || trimmed is "1" or "-1";
    }

    private static bool? TryParseNullableBool(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        var trimmed = value.Trim();
        if (trimmed.Equals("True", StringComparison.OrdinalIgnoreCase) || trimmed is "1" or "-1") return true;
        if (trimmed.Equals("False", StringComparison.OrdinalIgnoreCase) || trimmed == "0") return false;
        return null;
    }
}
