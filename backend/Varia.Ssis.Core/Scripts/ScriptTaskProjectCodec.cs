using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Xml.Linq;

namespace Varia.Ssis.Core.Scripts;

/// <summary>
/// Codec for Control Flow <c>Microsoft.ScriptTask</c> VSTA project storage:
/// reads and writes <c>&lt;DTS:ObjectData&gt;&lt;ScriptProject&gt;</c> (<c>&lt;ProjectItem&gt;</c> and <c>&lt;BinaryItem&gt;</c>).
/// </summary>
public static class ScriptTaskProjectCodec
{
    public static bool IsScriptTask(DtsxExecutable executable)
    {
        ArgumentNullException.ThrowIfNull(executable);
        return MatchesScriptTaskType(executable.CreationName)
            || MatchesScriptTaskType(executable.ExecutableType)
            || executable.RawObjectData?.Elements().Any(e => e.Name.LocalName == "ScriptProject") == true;
    }

    public static bool TryRead(DtsxExecutable executable, [NotNullWhen(true)] out ScriptTaskProject? project)
    {
        ArgumentNullException.ThrowIfNull(executable);
        project = null;
        if (executable.RawObjectData is null)
        {
            return false;
        }

        var scriptProjectEl = executable.RawObjectData.Elements().FirstOrDefault(e => e.Name.LocalName == "ScriptProject");
        if (scriptProjectEl is null)
        {
            return false;
        }

        var name = scriptProjectEl.Attribute("Name")?.Value;
        if (string.IsNullOrWhiteSpace(name))
        {
            return false;
        }

        try
        {
            project = ReadElement(scriptProjectEl);
            return true;
        }
        catch (SsisCoreException)
        {
            project = null;
            return false;
        }
    }

    public static ScriptTaskProject Read(DtsxExecutable executable)
    {
        ArgumentNullException.ThrowIfNull(executable);
        if (executable.RawObjectData is null)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script Task '{executable.ObjectName}' has no <DTS:ObjectData> payload.");
        }

        var scriptProjectEl = executable.RawObjectData.Elements().FirstOrDefault(e => e.Name.LocalName == "ScriptProject")
            ?? throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script Task '{executable.ObjectName}' has no <ScriptProject> element.");

        return ReadElement(scriptProjectEl);
    }

    /// <summary>A project for a task without a readable one, with the variables the task has: they can be chosen before there is a script.</summary>
    internal static ScriptTaskProject CreateProject(DtsxExecutable executable, string language, string entryPoint)
    {
        var project = new ScriptTaskProject
        {
            ProjectName = ScriptComponentCodec.GenerateVstaProjectName(SsisScriptKind.ScriptTask),
            Language = language,
            EntryPoint = entryPoint,
        };
        var element = executable.RawObjectData?.Elements().FirstOrDefault(e => e.Name.LocalName == "ScriptProject");
        project.ReadOnlyVariables.AddRange(SsisScriptManifestSerializer.ParseVariableCsv(element?.Attribute("ReadOnlyVariables")?.Value));
        project.ReadWriteVariables.AddRange(SsisScriptManifestSerializer.ParseVariableCsv(element?.Attribute("ReadWriteVariables")?.Value));
        return project;
    }

    public static ScriptTaskProject ReadElement(XElement element)
    {
        ArgumentNullException.ThrowIfNull(element);
        var scriptProjectEl = element.Name.LocalName == "ScriptProject"
            ? element
            : element.Elements().FirstOrDefault(e => e.Name.LocalName == "ScriptProject")
                ?? throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Expected a <ScriptProject> element.");

        var name = scriptProjectEl.Attribute("Name")?.Value;
        SsisScriptManifestSerializer.ValidateVstaProjectName(name);

        var major = TryParseInt(scriptProjectEl.Attribute("VSTAMajorVersion")?.Value) ?? 17;
        var minor = TryParseInt(scriptProjectEl.Attribute("VSTAMinorVersion")?.Value) ?? 0;
        var language = scriptProjectEl.Attribute("Language")?.Value;
        var entryPoint = scriptProjectEl.Attribute("EntryPoint")?.Value;

        var project = new ScriptTaskProject
        {
            ProjectName = name!,
            VstaMajorVersion = major,
            VstaMinorVersion = minor,
            Language = string.IsNullOrWhiteSpace(language) ? "CSharp" : language,
            EntryPoint = string.IsNullOrWhiteSpace(entryPoint) ? "Main" : entryPoint,
        };

        project.ReadOnlyVariables.AddRange(SsisScriptManifestSerializer.ParseVariableCsv(scriptProjectEl.Attribute("ReadOnlyVariables")?.Value));
        project.ReadWriteVariables.AddRange(SsisScriptManifestSerializer.ParseVariableCsv(scriptProjectEl.Attribute("ReadWriteVariables")?.Value));

        var knownAttrs = new HashSet<XName>
        {
            "Name", "VSTAMajorVersion", "VSTAMinorVersion", "Language", "EntryPoint",
            "ReadOnlyVariables", "ReadWriteVariables",
        };
        foreach (var attr in scriptProjectEl.Attributes())
        {
            if (!knownAttrs.Contains(attr.Name))
            {
                project.UnknownAttributes[attr.Name] = attr.Value;
            }
        }

        long totalSourceChars = 0;
        long totalBinaryBytes = 0;

        foreach (var child in scriptProjectEl.Elements())
        {
            if (child.Name.LocalName == "ProjectItem")
            {
                if (project.ProjectItems.Count >= SsisScriptLimits.MaxSourceItems)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"ScriptTask exceeds maximum of {SsisScriptLimits.MaxSourceItems} ProjectItem entries.");
                }

                var rawPath = child.Attribute("Name")?.Value;
                if (string.IsNullOrWhiteSpace(rawPath))
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "<ProjectItem> is missing required Name attribute.");
                }

                var normalizedPath = SsisPathGuard.NormalizeRelativeSsisPath(rawPath);
                var encoding = child.Attribute("Encoding")?.Value;
                var content = child.Value.Replace("\r\n", "\n");
                if (content.Length > SsisScriptLimits.MaxSourceFileChars)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"ProjectItem '{normalizedPath}' exceeds maximum length of {SsisScriptLimits.MaxSourceFileChars} characters.");
                }
                totalSourceChars += content.Length;
                if (totalSourceChars > SsisScriptLimits.MaxTotalSourceChars)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Total script source size exceeds maximum limit.");
                }

                project.ProjectItems.Add(new SsisScriptSourceItem(
                    normalizedPath,
                    content,
                    string.IsNullOrWhiteSpace(encoding) ? "UTF8" : encoding));
            }
            else if (child.Name.LocalName == "BinaryItem")
            {
                if (project.BinaryItems.Count >= SsisScriptLimits.MaxBinaryItems)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"ScriptTask exceeds maximum of {SsisScriptLimits.MaxBinaryItems} BinaryItem entries.");
                }

                var binaryName = child.Attribute("Name")?.Value;
                if (string.IsNullOrWhiteSpace(binaryName))
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "<BinaryItem> is missing required Name attribute.");
                }
                ValidateBinaryItemName(binaryName);

                var bytes = DecodeBase64Bounded(child.Value, binaryName, SsisScriptLimits.MaxSelfContainedBinaryBytes);
                totalBinaryBytes += bytes.Length;
                if (totalBinaryBytes > SsisScriptLimits.MaxTotalBinaryBytes)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Total script binary size exceeds maximum limit.");
                }

                project.BinaryItems.Add(new SsisScriptBinaryItem(binaryName, bytes));
            }
            else
            {
                project.UnknownElements.Add(new XElement(child));
            }
        }

        return project;
    }

    public static XElement ToElement(ScriptTaskProject project, bool includeBinaries = true)
    {
        ArgumentNullException.ThrowIfNull(project);
        SsisScriptManifestSerializer.ValidateVstaProjectName(project.ProjectName);

        var el = new XElement(
            "ScriptProject",
            new XAttribute("Name", project.ProjectName),
            new XAttribute("VSTAMajorVersion", project.VstaMajorVersion.ToString(CultureInfo.InvariantCulture)),
            new XAttribute("VSTAMinorVersion", project.VstaMinorVersion.ToString(CultureInfo.InvariantCulture)),
            new XAttribute("Language", string.IsNullOrWhiteSpace(project.Language) ? "CSharp" : project.Language));

        if (!string.IsNullOrWhiteSpace(project.EntryPoint) && !project.EntryPoint.Equals("Main", StringComparison.Ordinal))
        {
            el.Add(new XAttribute("EntryPoint", project.EntryPoint));
        }

        var roCsv = SsisScriptManifestSerializer.FormatVariableCsv(project.ReadOnlyVariables);
        if (roCsv.Length > 0)
        {
            el.Add(new XAttribute("ReadOnlyVariables", roCsv));
        }

        var rwCsv = SsisScriptManifestSerializer.FormatVariableCsv(project.ReadWriteVariables);
        if (rwCsv.Length > 0)
        {
            el.Add(new XAttribute("ReadWriteVariables", rwCsv));
        }

        foreach (var (attrName, attrVal) in project.UnknownAttributes.OrderBy(p => p.Key.ToString(), StringComparer.Ordinal))
        {
            el.Add(new XAttribute(attrName, attrVal));
        }

        foreach (var item in project.ProjectItems.OrderBy(i => i.RelativePath, StringComparer.Ordinal))
        {
            var normalizedPath = SsisPathGuard.NormalizeRelativeSsisPath(item.RelativePath);
            // SSDT uses Windows backslash separators inside <ProjectItem Name="Properties\AssemblyInfo.cs">.
            var vstaName = normalizedPath.Replace('/', '\\');
            var itemEl = new XElement(
                "ProjectItem",
                new XAttribute("Name", vstaName),
                new XAttribute("Encoding", string.IsNullOrWhiteSpace(item.Encoding) ? "UTF8" : item.Encoding));
            AddCDataSafe(itemEl, item.Content.Replace("\r\n", "\n"));
            el.Add(itemEl);
        }

        if (includeBinaries)
        {
            long totalWrittenBytes = 0;
            foreach (var bin in project.BinaryItems.OrderBy(b => b.Name, StringComparer.Ordinal))
            {
                ValidateBinaryItemName(bin.Name);
                if (bin.Bytes.Length > SsisScriptLimits.MaxSelfContainedBinaryBytes)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"BinaryItem '{bin.Name}' exceeds maximum allowed size.");
                }
                totalWrittenBytes += bin.Bytes.Length;
                if (totalWrittenBytes > SsisScriptLimits.MaxTotalBinaryBytes)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Total script binary size exceeds maximum limit.");
                }
                el.Add(new XElement(
                    "BinaryItem",
                    new XAttribute("Name", bin.Name),
                    Convert.ToBase64String(bin.Bytes)));
            }
        }

        foreach (var unknown in project.UnknownElements)
        {
            el.Add(new XElement(unknown));
        }

        return el;
    }

    public static void Write(DtsxExecutable executable, ScriptTaskProject project, bool includeBinaries = true)
    {
        ArgumentNullException.ThrowIfNull(executable);
        ArgumentNullException.ThrowIfNull(project);

        var scriptEl = ToElement(project, includeBinaries);
        if (executable.RawObjectData is null)
        {
            executable.RawObjectData = new XElement(SsisNamespaces.Dts + "ObjectData", scriptEl);
            return;
        }

        var existing = executable.RawObjectData.Elements().FirstOrDefault(e => e.Name.LocalName == "ScriptProject");
        if (existing is not null)
        {
            existing.ReplaceWith(scriptEl);
        }
        else
        {
            executable.RawObjectData.Add(scriptEl);
        }
    }

    public static bool StripBinaries(DtsxExecutable executable)
    {
        ArgumentNullException.ThrowIfNull(executable);
        if (!IsScriptTask(executable) || executable.RawObjectData is null)
        {
            return false;
        }

        var project = Read(executable);
        if (project.BinaryItems.Count == 0)
        {
            return false;
        }

        Write(executable, project, includeBinaries: false);
        return true;
    }

    internal static void AddCDataSafe(XElement target, string text)
    {
        // XML CDATA sections cannot contain the literal sequence "]]>". Split into adjacent CDATA nodes per XML 1.0.
        if (!text.Contains("]]>", StringComparison.Ordinal))
        {
            target.Add(new XCData(text));
            return;
        }

        var start = 0;
        while (start < text.Length)
        {
            var idx = text.IndexOf("]]>", start, StringComparison.Ordinal);
            if (idx < 0)
            {
                target.Add(new XCData(text[start..]));
                break;
            }
            target.Add(new XCData(text[start..(idx + 2)]));
            start = idx + 2;
        }
    }

    internal static byte[] DecodeBase64Bounded(string rawBase64, string itemName, int maxBytes)
    {
        var trimmed = rawBase64.Trim();
        if (trimmed.Length == 0)
        {
            return [];
        }

        // Upper-bound decoded byte length before allocating.
        var maxBase64Chars = ((long)maxBytes + 2) / 3 * 4 + (maxBytes / 16) + 64;
        if (trimmed.Length > maxBase64Chars)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Binary payload '{itemName}' exceeds maximum size.");
        }

        try
        {
            var bytes = Convert.FromBase64String(trimmed);
            if (bytes.Length > maxBytes)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Binary payload '{itemName}' exceeds maximum size of {maxBytes} bytes.");
            }
            return bytes;
        }
        catch (FormatException error)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Binary payload '{itemName}' is not valid base64.", error);
        }
    }

    internal static void ValidateBinaryItemName(string binaryName)
    {
        _ = SsisPathGuard.NormalizeRelativeSsisPath(binaryName);
    }

    private static bool MatchesScriptTaskType(string? value) =>
        !string.IsNullOrWhiteSpace(value)
        && (value.Equals("Microsoft.ScriptTask", StringComparison.OrdinalIgnoreCase)
            || value.Equals("STOCK:ScriptTask", StringComparison.OrdinalIgnoreCase)
            || value.StartsWith("Microsoft.SqlServer.Dts.Tasks.ScriptTask.ScriptTask", StringComparison.OrdinalIgnoreCase));

    private static int? TryParseInt(string? value) =>
        int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed) ? parsed : null;
}
