using System.Globalization;
using System.Xml.Linq;

namespace Varia.Ssis.Core.Scripts;

/// <summary>
/// Codec for Data Flow <c>ScriptComponent</c> VSTA storage:
/// reads and writes flat alternating <c>[relativePath, content]</c> string arrays inside
/// <c>&lt;property name="SourceCode" isArray="true"&gt;</c> and <c>&lt;property name="BinaryCode" isArray="true"&gt;</c>,
/// keyed by <c>VSTAProjectName</c> (<c>SC_&lt;32-hex-guid&gt;</c>).
/// </summary>
public static class ScriptComponentCodec
{
    public const string SourceCodePropertyName = "SourceCode";
    public const string BinaryCodePropertyName = "BinaryCode";
    public const string VstaProjectNamePropertyName = "VSTAProjectName";
    public const string ScriptLanguagePropertyName = "ScriptLanguage";
    public const string ReadOnlyVariablesPropertyName = "ReadOnlyVariables";
    public const string ReadWriteVariablesPropertyName = "ReadWriteVariables";
    public const string BreakpointCollectionPropertyName = "BreakpointCollection";
    public const string MetadataChecksum140PropertyName = "MetadataChecksum140";
    public const string UserComponentTypeNamePropertyName = "UserComponentTypeName";

    public static bool IsScriptComponent(DtsxPipelineComponent component)
    {
        ArgumentNullException.ThrowIfNull(component);
        var userType = FindProperty(component, UserComponentTypeNamePropertyName)?.Value;
        if (!string.IsNullOrWhiteSpace(userType)
            && (userType.Equals("Microsoft.ScriptComponentHost", StringComparison.OrdinalIgnoreCase)
                || userType.StartsWith("Microsoft.SqlServer.Dts.Pipeline.ScriptComponentHost", StringComparison.OrdinalIgnoreCase)))
        {
            return true;
        }

        // Also detect Script Components that declare VSTAProjectName + SourceCode directly.
        return FindProperty(component, VstaProjectNamePropertyName) is not null
            && FindProperty(component, SourceCodePropertyName) is not null;
    }

    public static ScriptComponentProject Read(DtsxPipelineComponent component)
    {
        ArgumentNullException.ThrowIfNull(component);
        if (!IsScriptComponent(component))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Data Flow component '{component.Name}' is not a Script Component.");
        }

        var vstaProjectName = FindProperty(component, VstaProjectNamePropertyName)?.Value?.Trim();
        if (string.IsNullOrWhiteSpace(vstaProjectName))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script Component '{component.Name}' is missing VSTAProjectName.");
        }

        var language = FindProperty(component, ScriptLanguagePropertyName)?.Value?.Trim();
        var userType = FindProperty(component, UserComponentTypeNamePropertyName)?.Value?.Trim();
        var checksum = FindProperty(component, MetadataChecksum140PropertyName)?.Value ?? string.Empty;

        var project = new ScriptComponentProject
        {
            VstaProjectName = vstaProjectName,
            Language = string.IsNullOrWhiteSpace(language) ? "CSharp" : language,
            UserComponentTypeName = string.IsNullOrWhiteSpace(userType) ? "Microsoft.ScriptComponentHost" : userType,
            MetadataChecksum140 = checksum,
        };

        project.ReadOnlyVariables.AddRange(SsisScriptManifestSerializer.ParseVariableCsv(FindProperty(component, ReadOnlyVariablesPropertyName)?.Value));
        project.ReadWriteVariables.AddRange(SsisScriptManifestSerializer.ParseVariableCsv(FindProperty(component, ReadWriteVariablesPropertyName)?.Value));

        // Parse SourceCode flat alternating [relativePath, content] string array.
        var sourceProp = FindProperty(component, SourceCodePropertyName);
        if (sourceProp is not null)
        {
            var elements = ReadArrayElements(sourceProp, SourceCodePropertyName);
            if ((elements.Count & 1) != 0)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script Component '{component.Name}' SourceCode array has odd element count ({elements.Count}); expected [relativePath, content] pairs.");
            }

            long totalChars = 0;
            for (var i = 0; i < elements.Count; i += 2)
            {
                if (project.SourceItems.Count >= SsisScriptLimits.MaxSourceItems)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script Component '{component.Name}' exceeds maximum of {SsisScriptLimits.MaxSourceItems} source files.");
                }

                var normalizedPath = SsisPathGuard.NormalizeRelativeSsisPath(elements[i]);
                var content = elements[i + 1].Replace("\r\n", "\n");
                if (content.Length > SsisScriptLimits.MaxSourceFileChars)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"SourceCode item '{normalizedPath}' exceeds maximum length of {SsisScriptLimits.MaxSourceFileChars} characters.");
                }
                totalChars += content.Length;
                if (totalChars > SsisScriptLimits.MaxTotalSourceChars)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Total script component source size exceeds maximum limit.");
                }

                project.SourceItems.Add(new SsisScriptSourceItem(normalizedPath, content, "UTF8"));
            }
        }

        // Parse BinaryCode flat alternating [relativePath, base64Content] string array.
        var binaryProp = FindProperty(component, BinaryCodePropertyName);
        if (binaryProp is not null)
        {
            var elements = ReadArrayElements(binaryProp, BinaryCodePropertyName);
            if ((elements.Count & 1) != 0)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script Component '{component.Name}' BinaryCode array has odd element count ({elements.Count}); expected [relativePath, base64] pairs.");
            }

            long totalBytes = 0;
            for (var i = 0; i < elements.Count; i += 2)
            {
                if (project.BinaryItems.Count >= SsisScriptLimits.MaxBinaryItems)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script Component '{component.Name}' exceeds maximum of {SsisScriptLimits.MaxBinaryItems} binary items.");
                }

                var normalizedPath = SsisPathGuard.NormalizeRelativeSsisPath(elements[i]);
                var bytes = ScriptTaskProjectCodec.DecodeBase64Bounded(elements[i + 1], normalizedPath, SsisScriptLimits.MaxBinaryBytes);
                totalBytes += bytes.Length;
                if (totalBytes > SsisScriptLimits.MaxTotalBinaryBytes)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Total script component binary size exceeds maximum limit.");
                }

                project.BinaryItems.Add(new SsisScriptBinaryItem(normalizedPath, bytes));
            }
        }

        var bpProp = FindProperty(component, BreakpointCollectionPropertyName);
        if (bpProp is not null)
        {
            project.Breakpoints.AddRange(ReadArrayElements(bpProp, BreakpointCollectionPropertyName));
        }

        return project;
    }

    public static void Write(DtsxPipelineComponent component, ScriptComponentProject project, bool includeBinaries = true)
    {
        ArgumentNullException.ThrowIfNull(component);
        ArgumentNullException.ThrowIfNull(project);
        if (string.IsNullOrWhiteSpace(project.VstaProjectName))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "ScriptComponentProject.VstaProjectName is required.");
        }

        // Build alternating [relativePath, content] entries for SourceCode (using SSDT backslash paths).
        var sourceEntries = new List<string>(project.SourceItems.Count * 2);
        foreach (var item in project.SourceItems.OrderBy(s => s.RelativePath, StringComparer.Ordinal))
        {
            var normalized = SsisPathGuard.NormalizeRelativeSsisPath(item.RelativePath);
            sourceEntries.Add(normalized.Replace('/', '\\'));
            sourceEntries.Add(item.Content.Replace("\r\n", "\n"));
        }
        SetArrayProperty(
            component,
            SourceCodePropertyName,
            sourceEntries,
            defaultDescription: "Stores the source code of the component",
            useCData: true);

        // Build alternating [relativePath, base64] entries for BinaryCode.
        var binaryEntries = new List<string>(includeBinaries ? project.BinaryItems.Count * 2 : 0);
        if (includeBinaries)
        {
            foreach (var bin in project.BinaryItems.OrderBy(b => b.Name, StringComparer.Ordinal))
            {
                var normalized = SsisPathGuard.NormalizeRelativeSsisPath(bin.Name);
                if (bin.Bytes.Length > SsisScriptLimits.MaxBinaryBytes)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"BinaryCode item '{normalized}' exceeds maximum allowed size.");
                }
                binaryEntries.Add(normalized.Replace('/', '\\'));
                binaryEntries.Add(Convert.ToBase64String(bin.Bytes));
            }
        }
        SetArrayProperty(
            component,
            BinaryCodePropertyName,
            binaryEntries,
            defaultDescription: "Stores the binary representation of the component",
            useCData: true);

        SetScalarProperty(component, VstaProjectNamePropertyName, project.VstaProjectName, "NOTBROWSABLE");
        SetScalarProperty(component, ScriptLanguagePropertyName, string.IsNullOrWhiteSpace(project.Language) ? "CSharp" : project.Language);
        SetScalarProperty(component, ReadOnlyVariablesPropertyName, SsisScriptManifestSerializer.FormatVariableCsv(project.ReadOnlyVariables));
        SetScalarProperty(component, ReadWriteVariablesPropertyName, SsisScriptManifestSerializer.FormatVariableCsv(project.ReadWriteVariables));
        SetArrayProperty(component, BreakpointCollectionPropertyName, project.Breakpoints, defaultDescription: "List of breakpoints present on the script.", useCData: false);
        SetScalarProperty(component, MetadataChecksum140PropertyName, project.MetadataChecksum140 ?? string.Empty, "NOTBROWSABLE");
        SetScalarProperty(component, UserComponentTypeNamePropertyName, string.IsNullOrWhiteSpace(project.UserComponentTypeName) ? "Microsoft.ScriptComponentHost" : project.UserComponentTypeName);
    }

    public static bool StripBinaries(DtsxPipelineComponent component)
    {
        ArgumentNullException.ThrowIfNull(component);
        if (!IsScriptComponent(component))
        {
            return false;
        }

        var project = Read(component);
        if (project.BinaryItems.Count == 0)
        {
            return false;
        }

        Write(component, project, includeBinaries: false);
        return true;
    }

    public static string GenerateVstaProjectName(SsisScriptKind kind)
    {
        var prefix = kind == SsisScriptKind.ScriptTask ? "ST_" : "SC_";
        return prefix + Guid.NewGuid().ToString("N");
    }

    private static DtsxComponentProperty? FindProperty(DtsxPipelineComponent component, string name) =>
        component.Properties.FirstOrDefault(p => p.Name.Equals(name, StringComparison.OrdinalIgnoreCase));

    private static List<string> ReadArrayElements(DtsxComponentProperty property, string propertyName)
    {
        if (!property.IsArray && property.RawElement is null)
        {
            return [];
        }

        if (property.RawElement is null)
        {
            return [];
        }

        var arrayElementsEl = property.RawElement.Elements().FirstOrDefault(e => e.Name.LocalName == "arrayElements");
        if (arrayElementsEl is null)
        {
            return [];
        }

        var items = arrayElementsEl.Elements()
            .Where(e => e.Name.LocalName == "arrayElement")
            .Select(e => e.Value)
            .ToList();

        var declaredCountAttr = arrayElementsEl.Attribute("arrayElementCount")?.Value;
        if (!string.IsNullOrWhiteSpace(declaredCountAttr)
            && int.TryParse(declaredCountAttr, NumberStyles.Integer, CultureInfo.InvariantCulture, out var declaredCount)
            && declaredCount != items.Count)
        {
            throw new SsisCoreException(
                SsisErrorCodes.ScriptFormatError,
                $"Property '{propertyName}' declares arrayElementCount={declaredCount} but contains {items.Count} elements.");
        }

        return items;
    }

    private static void SetScalarProperty(DtsxPipelineComponent component, string name, string value, string? defaultTypeConverter = null)
    {
        var existing = FindProperty(component, name);
        if (existing is not null)
        {
            existing.Value = value;
            existing.RawElement = null;
            return;
        }

        var created = new DtsxComponentProperty
        {
            Name = name,
            DataType = "System.String",
            Value = value,
        };
        if (defaultTypeConverter is not null)
        {
            created.UnknownAttributes["typeConverter"] = defaultTypeConverter;
        }
        component.Properties.Add(created);
    }

    private static void SetArrayProperty(
        DtsxPipelineComponent component,
        string name,
        IReadOnlyList<string> values,
        string defaultDescription,
        bool useCData)
    {
        var existing = FindProperty(component, name);
        XElement propEl;
        if (existing?.RawElement is not null)
        {
            propEl = new XElement(existing.RawElement);
            propEl.RemoveNodes();
        }
        else
        {
            propEl = new XElement(
                "property",
                new XAttribute("dataType", existing?.DataType ?? "System.String"),
                new XAttribute("description", existing?.Description ?? defaultDescription),
                new XAttribute("isArray", "true"),
                new XAttribute("name", name));
            if (useCData)
            {
                propEl.Add(new XAttribute("state", existing?.State ?? "cdata"));
            }
            if (existing is not null)
            {
                foreach (var (attrName, attrVal) in existing.UnknownAttributes.OrderBy(p => p.Key.ToString(), StringComparer.Ordinal))
                {
                    propEl.SetAttributeValue(attrName, attrVal);
                }
            }
        }

        var arrayEl = new XElement(
            "arrayElements",
            new XAttribute("arrayElementCount", values.Count.ToString(CultureInfo.InvariantCulture)));

        foreach (var value in values)
        {
            var elem = new XElement("arrayElement", new XAttribute("dataType", "System.String"));
            if (useCData)
            {
                ScriptTaskProjectCodec.AddCDataSafe(elem, value);
            }
            else
            {
                elem.Value = value;
            }
            arrayEl.Add(elem);
        }

        propEl.Add(arrayEl);

        if (existing is not null)
        {
            existing.IsArray = true;
            existing.Value = null;
            existing.RawElement = propEl;
        }
        else
        {
            component.Properties.Add(new DtsxComponentProperty
            {
                Name = name,
                DataType = "System.String",
                Description = defaultDescription,
                State = useCData ? "cdata" : null,
                IsArray = true,
                RawElement = propEl,
            });
        }
    }
}
