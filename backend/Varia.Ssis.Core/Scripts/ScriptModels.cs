using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using System.Xml.Linq;

namespace Varia.Ssis.Core.Scripts;

public enum SsisScriptKind
{
    ScriptTask = 0,
    ScriptComponent = 1,
}

public enum SsisScriptTier
{
    TierA = 0,
    TierB = 1,
}

public enum RuntimeDeploymentMode
{
    FrameworkDependent = 0,
    SelfContained = 1,
}

public static class SsisScriptLimits
{
    public const int MaxSourceItems = 512;
    public const int MaxBinaryItems = 128;
    public const int MaxSourceFileChars = 1_000_000;
    public const long MaxTotalSourceChars = 16_000_000;
    public const int MaxBinaryBytes = 32 * 1024 * 1024;
    public const int MaxSelfContainedBinaryBytes = 128 * 1024 * 1024;
    public const long MaxTotalBinaryBytes = 192L * 1024 * 1024;
    public const int MaxSharedLibraries = 32;
    public const int MaxPackageReferences = 128;
    public const int MaxVariables = 512;
    public const int MaxContractSlots = 256;
    public const int MaxManifestBytes = 1024 * 1024;
}

public sealed record SsisScriptSourceItem(
    string RelativePath,
    string Content,
    string Encoding = "UTF8");

public sealed record SsisScriptBinaryItem(
    string Name,
    byte[] Bytes);

public sealed class ScriptTaskProject
{
    public required string ProjectName { get; set; }
    public int VstaMajorVersion { get; set; } = 17;
    public int VstaMinorVersion { get; set; }
    public string Language { get; set; } = "CSharp";
    public string EntryPoint { get; set; } = "Main";
    public List<string> ReadOnlyVariables { get; init; } = [];
    public List<string> ReadWriteVariables { get; init; } = [];
    public List<SsisScriptSourceItem> ProjectItems { get; init; } = [];
    public List<SsisScriptBinaryItem> BinaryItems { get; init; } = [];
    public Dictionary<XName, string> UnknownAttributes { get; init; } = [];
    public List<XElement> UnknownElements { get; init; } = [];
}

public sealed class ScriptComponentProject
{
    public required string VstaProjectName { get; set; }
    public string Language { get; set; } = "CSharp";
    public string UserComponentTypeName { get; set; } = "Microsoft.ScriptComponentHost";
    public string MetadataChecksum140 { get; set; } = string.Empty;
    public List<string> ReadOnlyVariables { get; init; } = [];
    public List<string> ReadWriteVariables { get; init; } = [];
    public List<SsisScriptSourceItem> SourceItems { get; init; } = [];
    public List<SsisScriptBinaryItem> BinaryItems { get; init; } = [];
    public List<string> Breakpoints { get; init; } = [];
}

public sealed record ScriptNuGetPackageRef(
    string Id,
    string Version);

public sealed record ScriptSharedLibraryRef(
    string Path,
    string? TargetFramework = null);

public sealed record ScriptContractSlot(
    string Name,
    string ClrType = "string",
    bool Required = true,
    string? Description = null,
    string? DefaultValue = null);

public sealed record ScriptContractColumnSlot(
    string Name,
    string ClrType = "string",
    bool Required = true,
    bool ReadWrite = false,
    string? Description = null);

public sealed class SsisScriptContract
{
    public List<ScriptContractSlot> Inputs { get; init; } = [];
    public List<ScriptContractSlot> Outputs { get; init; } = [];
    public List<ScriptContractColumnSlot> InputColumns { get; init; } = [];
    public List<ScriptContractColumnSlot> OutputColumns { get; init; } = [];

    [JsonIgnore]
    public bool IsEmpty => Inputs.Count == 0 && Outputs.Count == 0 && InputColumns.Count == 0 && OutputColumns.Count == 0;
}

/// <summary>
/// Persisted as <c>varia.script.json</c> inside the externalized script folder referenced by
/// <see cref="VariaScriptBinding.SourcePath"/>.
/// </summary>
public sealed class SsisScriptManifest
{
    public const int CurrentSchemaVersion = 1;
    public const string FileName = "varia.script.json";

    public int SchemaVersion { get; set; } = CurrentSchemaVersion;
    public required string Kind { get; set; }
    public bool IsShared { get; set; }
    public string? VstaProjectName { get; set; }
    public string Language { get; set; } = "CSharp";
    public string? TargetServerVersion { get; set; } = "SQLServer2022";
    public string Tier { get; set; } = "tierA";
    public string? TargetFramework { get; set; }
    public string? ProxyDeliveryMode { get; set; }
    public string? ProxyPathParameter { get; set; }
    public string? RuntimeDeployment { get; set; }
    public int? BatchSize { get; set; }
    public string EntryPoint { get; set; } = "Main";
    public List<string> ReadOnlyVariables { get; init; } = [];
    public List<string> ReadWriteVariables { get; init; } = [];
    public List<ScriptNuGetPackageRef> Packages { get; init; } = [];
    public List<ScriptSharedLibraryRef> SharedLibraries { get; init; } = [];
    public SsisScriptContract? Contract { get; set; }
    public bool UseILRepackIfCached { get; set; }
}

public static partial class SsisScriptManifestSerializer
{
    private static readonly Regex SafeVstaProjectNameRegex = CreateSafeVstaProjectNameRegex();
    private static readonly Regex SafeEntryPointRegex = CreateSafeEntryPointRegex();
    private static readonly Regex SafeNuGetPackageIdRegex = CreateSafeNuGetPackageIdRegex();
    private static readonly Regex SafeNuGetPackageVersionRegex = CreateSafeNuGetPackageVersionRegex();

    [GeneratedRegex(@"^[A-Za-z_][A-Za-z0-9_.-]{0,127}$", RegexOptions.CultureInvariant)]
    private static partial Regex CreateSafeVstaProjectNameRegex();

    [GeneratedRegex(@"^[A-Za-z_][A-Za-z0-9_]{0,127}$", RegexOptions.CultureInvariant)]
    private static partial Regex CreateSafeEntryPointRegex();

    [GeneratedRegex(@"^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,126}[A-Za-z0-9])?$", RegexOptions.CultureInvariant)]
    private static partial Regex CreateSafeNuGetPackageIdRegex();

    [GeneratedRegex(@"^[A-Za-z0-9](?:[A-Za-z0-9.+-]{0,62}[A-Za-z0-9])?$", RegexOptions.CultureInvariant)]
    private static partial Regex CreateSafeNuGetPackageVersionRegex();

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        WriteIndented = true,
        NewLine = "\n",
        MaxDepth = 16,
    };

    public static SsisScriptManifest Parse(string json)
    {
        ArgumentNullException.ThrowIfNull(json);
        try
        {
            var manifest = JsonSerializer.Deserialize<SsisScriptManifest>(json, JsonOptions);
            if (manifest is null)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Script manifest JSON is empty.");
            }
            if (manifest.SchemaVersion != SsisScriptManifest.CurrentSchemaVersion)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Unsupported script manifest schemaVersion '{manifest.SchemaVersion}'.");
            }
            Validate(manifest);
            return manifest;
        }
        catch (JsonException error)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Script manifest JSON is malformed: " + error.Message, error);
        }
    }

    public static string Write(SsisScriptManifest manifest)
    {
        ArgumentNullException.ThrowIfNull(manifest);
        Validate(manifest);
        var normalized = JsonSerializer.Serialize(manifest, JsonOptions).Replace("\r\n", "\n");
        return normalized.EndsWith('\n') ? normalized : normalized + "\n";
    }

    public static void ValidateVstaProjectName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name) || !SafeVstaProjectNameRegex.IsMatch(name))
        {
            throw new SsisCoreException(
                SsisErrorCodes.ScriptFormatError,
                "VstaProjectName must match ^[A-Za-z_][A-Za-z0-9_.-]{0,127}$ (no MSBuild expressions or path characters).");
        }
    }

    public static void Validate(SsisScriptManifest manifest)
    {
        if (manifest.Kind is not ("scriptTask" or "scriptComponent"))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Unsupported script manifest kind '{manifest.Kind}'.");
        }
        if (!manifest.IsShared)
        {
            ValidateVstaProjectName(manifest.VstaProjectName);
        }
        else if (manifest.VstaProjectName is not null)
        {
            ValidateVstaProjectName(manifest.VstaProjectName);
        }
        if (manifest.TargetServerVersion is not null
            && !SsisEnumParsing.TryParseTargetServerVersion(manifest.TargetServerVersion, out _))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Unsupported script targetServerVersion '{manifest.TargetServerVersion}'.");
        }
        if (manifest.Language is not ("CSharp" or "VisualBasic"))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Unsupported script language '{manifest.Language}'.");
        }
        if (string.IsNullOrWhiteSpace(manifest.EntryPoint) || !SafeEntryPointRegex.IsMatch(manifest.EntryPoint))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Script EntryPoint must be a valid C# identifier (1-128 chars).");
        }
        if (manifest.Tier is not ("tierA" or "tierB"))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Unsupported script tier '{manifest.Tier}'.");
        }
        if (manifest.TargetFramework is not null && !IsAllowedScriptTfm(manifest.Tier, manifest.TargetFramework))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptUnsupportedTfm, $"Unsupported script targetFramework '{manifest.TargetFramework}' for tier '{manifest.Tier}'.");
        }
        if (manifest.ProxyDeliveryMode is not null && manifest.ProxyDeliveryMode is not ("proxyPath" or "verifiedCache"))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Unsupported proxyDeliveryMode '{manifest.ProxyDeliveryMode}' (expected 'proxyPath' or 'verifiedCache').");
        }
        if (manifest.ProxyPathParameter is not null && (manifest.ProxyPathParameter.Length == 0 || manifest.ProxyPathParameter.Length > 128 || manifest.ProxyPathParameter.IndexOfAny(['\0', '\r', '\n', '\u0085', '\u2028', '\u2029', '"', '\'']) >= 0))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Invalid proxyPathParameter name.");
        }
        if (manifest.RuntimeDeployment is not null && manifest.RuntimeDeployment is not ("frameworkDependent" or "selfContained"))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Unsupported runtimeDeployment '{manifest.RuntimeDeployment}' (expected 'frameworkDependent' or 'selfContained').");
        }
        if (manifest.BatchSize.HasValue && (manifest.BatchSize.Value < 1 || manifest.BatchSize.Value > 100_000))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Script batchSize must be between 1 and 100000.");
        }
        if (manifest.ReadOnlyVariables.Count > SsisScriptLimits.MaxVariables
            || manifest.ReadWriteVariables.Count > SsisScriptLimits.MaxVariables
            || manifest.ReadOnlyVariables.Count + manifest.ReadWriteVariables.Count > SsisScriptLimits.MaxVariables)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script manifest exceeds maximum of {SsisScriptLimits.MaxVariables} variable bindings.");
        }
        foreach (var v in manifest.ReadOnlyVariables.Concat(manifest.ReadWriteVariables))
        {
            if (string.IsNullOrWhiteSpace(v) || v.Length > 256 || v.IndexOfAny(['\0', '\r', '\n', '\u0085', '\u2028', '\u2029']) >= 0)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Script variable binding name is invalid or exceeds 256 characters.");
            }
        }
        if (manifest.Packages.Count > SsisScriptLimits.MaxPackageReferences)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script manifest exceeds maximum of {SsisScriptLimits.MaxPackageReferences} package references.");
        }
        if (manifest.SharedLibraries.Count > SsisScriptLimits.MaxSharedLibraries)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script manifest exceeds maximum of {SsisScriptLimits.MaxSharedLibraries} shared libraries.");
        }
        foreach (var pkg in manifest.Packages)
        {
            if (string.IsNullOrWhiteSpace(pkg.Id) || string.IsNullOrWhiteSpace(pkg.Version))
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Package reference requires both id and version.");
            }
            if (pkg.Id.Length > 128 || pkg.Version.Length > 64)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, "Package reference id or version exceeds maximum length.");
            }
            if (!SafeNuGetPackageIdRegex.IsMatch(pkg.Id) || pkg.Id.Contains("..", StringComparison.Ordinal))
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Package reference id '{pkg.Id}' contains invalid characters.");
            }
            if (!SafeNuGetPackageVersionRegex.IsMatch(pkg.Version) || pkg.Version.Contains("..", StringComparison.Ordinal))
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Package reference version '{pkg.Version}' contains invalid characters.");
            }
        }
        foreach (var lib in manifest.SharedLibraries)
        {
            _ = SsisPathGuard.NormalizeRelativeSsisPath(lib.Path);
            if (lib.TargetFramework is not null)
            {
                var allowed = manifest.Tier == "tierB"
                    ? IsAllowedTierBSharedTfm(lib.TargetFramework)
                    : IsAllowedTierASharedTfm(lib.TargetFramework);
                if (!allowed)
                {
                    var expected = manifest.Tier == "tierB"
                        ? "net10.0+ (e.g. net11.0), netstandard2.0, netstandard2.1"
                        : "netstandard2.0, net472";
                    throw new SsisCoreException(SsisErrorCodes.ScriptUnsupportedTfm, $"Shared library target framework '{lib.TargetFramework}' is not supported for {manifest.Tier} (allowed: {expected}).");
                }
            }
        }
        if (manifest.Contract is not null)
        {
            ValidateContract(manifest.Contract);
        }
    }

    private static void ValidateContract(SsisScriptContract contract)
    {
        var total = contract.Inputs.Count + contract.Outputs.Count + contract.InputColumns.Count + contract.OutputColumns.Count;
        if (total > SsisScriptLimits.MaxContractSlots)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script contract exceeds maximum of {SsisScriptLimits.MaxContractSlots} declared slots.");
        }
        ValidateSlotList(contract.Inputs, "inputs");
        ValidateSlotList(contract.Outputs, "outputs");
        ValidateColumnSlotList(contract.InputColumns, "inputColumns");
        ValidateColumnSlotList(contract.OutputColumns, "outputColumns");
    }

    private static void ValidateSlotList(IReadOnlyList<ScriptContractSlot> slots, string section)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var slot in slots)
        {
            ValidateContractSlotName(slot.Name, section);
            if (!seen.Add(slot.Name))
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Duplicate contract slot '{slot.Name}' in '{section}'.");
            }
            ValidateContractClrType(slot.ClrType, section);
            if (slot.Description is { Length: > 512 } || slot.DefaultValue is { Length: > 1024 })
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Contract slot '{slot.Name}' description or defaultValue exceeds maximum length.");
            }
        }
    }

    private static void ValidateColumnSlotList(IReadOnlyList<ScriptContractColumnSlot> slots, string section)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var slot in slots)
        {
            ValidateContractSlotName(slot.Name, section);
            if (!seen.Add(slot.Name))
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Duplicate contract column slot '{slot.Name}' in '{section}'.");
            }
            ValidateContractClrType(slot.ClrType, section);
            if (slot.Description is { Length: > 512 })
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Contract column slot '{slot.Name}' description exceeds maximum length.");
            }
        }
    }

    private static void ValidateContractSlotName(string name, string section)
    {
        if (string.IsNullOrWhiteSpace(name) || name.Length > 128 || name.IndexOfAny(['\0', '\r', '\n', '"', '\'']) >= 0)
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Invalid contract slot name in '{section}'.");
        }
    }

    private static void ValidateContractClrType(string clrType, string section)
    {
        if (!IsValidContractClrType(clrType))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Invalid contract CLR type '{clrType}' in '{section}'.");
        }
    }

    /// <summary>
    /// Strict CLR type syntax validator (identifiers, dotted namespaces, balanced generic arguments up to depth 4,
    /// nullable <c>?</c>, and array suffixes <c>[]</c>/<c>[,]</c>). Rejects operators, parentheses, comments,
    /// colons, quotes, and arbitrary C# expressions to prevent code injection into generated adapters.
    /// </summary>
    public static bool IsValidContractClrType(string? clrType)
    {
        if (string.IsNullOrWhiteSpace(clrType)) return false;
        var span = clrType.AsSpan().Trim();
        if (span.Length == 0 || span.Length > 128) return false;
        var pos = 0;
        return ParseClrTypeRef(span, ref pos, depth: 0) && pos == span.Length;
    }

    private static bool ParseClrTypeRef(ReadOnlySpan<char> text, ref int pos, int depth)
    {
        if (depth > 4) return false;
        SkipSpaces(text, ref pos);
        if (!ParseIdentifier(text, ref pos)) return false;

        while (pos < text.Length && text[pos] == '.')
        {
            pos++;
            if (!ParseIdentifier(text, ref pos)) return false;
        }

        if (pos < text.Length && text[pos] == '<')
        {
            pos++;
            if (!ParseClrTypeRef(text, ref pos, depth + 1)) return false;
            SkipSpaces(text, ref pos);
            var argCount = 1;
            while (pos < text.Length && text[pos] == ',')
            {
                if (++argCount > 8) return false;
                pos++;
                if (!ParseClrTypeRef(text, ref pos, depth + 1)) return false;
                SkipSpaces(text, ref pos);
            }
            if (pos >= text.Length || text[pos] != '>') return false;
            pos++;
        }

        if (pos < text.Length && text[pos] == '?')
        {
            pos++;
        }

        var arrayCount = 0;
        while (pos < text.Length && text[pos] == '[')
        {
            if (++arrayCount > 4) return false;
            pos++;
            var commas = 0;
            while (pos < text.Length && text[pos] == ',')
            {
                if (++commas > 3) return false;
                pos++;
            }
            if (pos >= text.Length || text[pos] != ']') return false;
            pos++;
            if (pos < text.Length && text[pos] == '?')
            {
                pos++;
            }
        }

        SkipSpaces(text, ref pos);
        return true;
    }

    private static bool ParseIdentifier(ReadOnlySpan<char> text, ref int pos)
    {
        if (pos >= text.Length) return false;
        var first = text[pos];
        if (first is not ((>= 'A' and <= 'Z') or (>= 'a' and <= 'z') or '_'))
        {
            return false;
        }
        pos++;
        while (pos < text.Length)
        {
            var ch = text[pos];
            if (ch is (>= 'A' and <= 'Z') or (>= 'a' and <= 'z') or (>= '0' and <= '9') or '_')
            {
                pos++;
            }
            else
            {
                break;
            }
        }
        return true;
    }

    private static void SkipSpaces(ReadOnlySpan<char> text, ref int pos)
    {
        while (pos < text.Length && text[pos] == ' ')
        {
            pos++;
        }
    }

    [GeneratedRegex(@"^net(\d+)\.0$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex CreateModernDotNetTfmRegex();

    private static readonly Regex ModernDotNetTfmRegex = CreateModernDotNetTfmRegex();

    /// <summary>Minimum supported modern .NET major version for Tier B scripts (net8.0 reached EOL Nov 2026).</summary>
    public const int MinSupportedTierBMajorVersion = 10;

    internal static bool TryParseModernDotNetMajor(string? tfm, out int major)
    {
        major = 0;
        if (string.IsNullOrWhiteSpace(tfm)) return false;
        var match = ModernDotNetTfmRegex.Match(tfm.Trim());
        if (!match.Success) return false;
        return int.TryParse(match.Groups[1].Value, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out major)
            && major is >= MinSupportedTierBMajorVersion and <= 99;
    }

    internal static bool IsAllowedTierASharedTfm(string tfm) =>
        tfm.Equals("netstandard2.0", StringComparison.OrdinalIgnoreCase)
        || tfm.Equals("net472", StringComparison.OrdinalIgnoreCase);

    internal static bool IsAllowedTierBSharedTfm(string tfm) =>
        TryParseModernDotNetMajor(tfm, out _)
        || tfm.Equals("netstandard2.0", StringComparison.OrdinalIgnoreCase)
        || tfm.Equals("netstandard2.1", StringComparison.OrdinalIgnoreCase);

    public static RuntimeDeploymentMode ParseRuntimeDeploymentMode(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return RuntimeDeploymentMode.FrameworkDependent;
        }
        var trimmed = value.Trim();
        if (trimmed.Equals("selfContained", StringComparison.OrdinalIgnoreCase))
        {
            return RuntimeDeploymentMode.SelfContained;
        }
        if (trimmed.Equals("frameworkDependent", StringComparison.OrdinalIgnoreCase))
        {
            return RuntimeDeploymentMode.FrameworkDependent;
        }
        throw new SsisCoreException(
            SsisErrorCodes.ScriptFormatError,
            $"Unsupported runtimeDeployment '{value}' (expected 'frameworkDependent' or 'selfContained').");
    }

    public static string FormatRuntimeDeploymentMode(RuntimeDeploymentMode mode) =>
        mode == RuntimeDeploymentMode.SelfContained ? "selfContained" : "frameworkDependent";

    internal static bool IsAllowedScriptTfm(string tier, string tfm) =>
        tier == "tierB"
            ? TryParseModernDotNetMajor(tfm, out _)
            : tfm.Equals("net472", StringComparison.OrdinalIgnoreCase);

    internal static List<string> ParseVariableCsv(string? csv)
    {
        if (string.IsNullOrWhiteSpace(csv))
        {
            return [];
        }
        var result = new List<string>();
        foreach (var raw in csv.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            if (!string.IsNullOrWhiteSpace(raw) && !result.Contains(raw, StringComparer.OrdinalIgnoreCase))
            {
                result.Add(raw);
            }
        }
        return result;
    }

    internal static string FormatVariableCsv(IReadOnlyList<string> variables) =>
        variables.Count == 0 ? string.Empty : string.Join(',', variables.Where(v => !string.IsNullOrWhiteSpace(v)).Select(v => v.Trim()));
}
