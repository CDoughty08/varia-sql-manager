using System.Text;
using System.Text.Json;

namespace Varia.Ssis.Core.Diff;

/// <summary>
/// Allowed Monaco editor language identifiers for Layer 3 / Layer 4 Semantic SSIS Git Diff.
/// </summary>
public static class SemanticDiffLanguages
{
    public const string GoogleSql = "googlesql";
    public const string Sql = "sql";
    public const string CSharp = "csharp";
    public const string PowerShell = "powershell";
    public const string Json = "json";
    public const string Xml = "xml";
    public const string PlainText = "plaintext";

    public static readonly IReadOnlyList<string> All =
    [
        GoogleSql,
        Sql,
        CSharp,
        PowerShell,
        Json,
        Xml,
        PlainText,
    ];

    private static readonly HashSet<string> ValidSet = new(All, StringComparer.OrdinalIgnoreCase);

    public static bool TryNormalize(string? raw, out string normalized)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            normalized = PlainText;
            return false;
        }

        var trimmed = raw.Trim().ToLowerInvariant();
        switch (trimmed)
        {
            case "tsql":
            case "t-sql":
            case "mssql":
                normalized = Sql;
                return true;
            case "bigquery":
            case "bqsql":
            case "googlesql":
                normalized = GoogleSql;
                return true;
            case "c#":
            case "cs":
            case "csharp":
                normalized = CSharp;
                return true;
            case "ps":
            case "ps1":
            case "powershell":
                normalized = PowerShell;
                return true;
            case "text":
            case "plain":
            case "plaintext":
                normalized = PlainText;
                return true;
            default:
                if (ValidSet.Contains(trimmed))
                {
                    normalized = trimmed;
                    return true;
                }
                normalized = PlainText;
                return false;
        }
    }
}

/// <summary>
/// Single declarative component hint rule from <c>.varia/component-hints.json</c>.
/// Matching uses strictly exact or prefix string comparison (zero regex / zero ReDoS),
/// and <see cref="ExtraSensitiveProperties"/> is strictly additive (can never un-redact built-in sensitive fields).
/// </summary>
public sealed record ComponentHintRule(
    string? MatchExact,
    string? MatchPrefix,
    string? DisplayName,
    string? DefaultLanguage,
    IReadOnlyDictionary<string, string> PropertyLanguages,
    IReadOnlyList<string> ExtraSensitiveProperties)
{
    public bool MatchesComponent(string? componentType)
    {
        if (string.IsNullOrWhiteSpace(componentType))
        {
            return false;
        }

        var candidate = componentType.Trim();
        if (!string.IsNullOrEmpty(MatchExact)
            && string.Equals(candidate, MatchExact, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        if (!string.IsNullOrEmpty(MatchPrefix)
            && candidate.StartsWith(MatchPrefix, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        return false;
    }

    public bool TryResolvePropertyLanguage(string? propertyName, out string language)
    {
        if (!string.IsNullOrWhiteSpace(propertyName))
        {
            var trimmed = propertyName.Trim();
            if (PropertyLanguages.TryGetValue(trimmed, out var exactLang))
            {
                language = exactLang;
                return true;
            }

            foreach (var pair in PropertyLanguages)
            {
                if (pair.Key.EndsWith('*') && pair.Key.Length > 1)
                {
                    var prefix = pair.Key[..^1];
                    if (trimmed.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                    {
                        language = pair.Value;
                        return true;
                    }
                }
            }
        }

        if (!string.IsNullOrEmpty(DefaultLanguage))
        {
            language = DefaultLanguage;
            return true;
        }

        language = SemanticDiffLanguages.PlainText;
        return false;
    }

    public bool IsExtraSensitiveProperty(string? propertyName)
    {
        if (string.IsNullOrWhiteSpace(propertyName) || ExtraSensitiveProperties.Count == 0)
        {
            return false;
        }

        var trimmed = propertyName.Trim();
        foreach (var entry in ExtraSensitiveProperties)
        {
            if (entry.EndsWith('*') && entry.Length > 1)
            {
                if (trimmed.StartsWith(entry[..^1], StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            else if (string.Equals(trimmed, entry, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }
}

/// <summary>
/// Bounded Layer 4 loader for optional <c>.varia/component-hints.json</c>.
/// Validates path containment via <see cref="SsisPathGuard"/>, checks <see cref="FileInfo.Length"/>
/// against <see cref="MaxHintsBytes"/> (64 KiB) BEFORE reading, parses JSON with
/// <see cref="JsonDocumentOptions.MaxDepth"/> = 16, caps rules at <see cref="MaxRules"/> (128),
/// allows exact/prefix matching only (zero regex / zero ReDoS), and makes
/// <c>extraSensitiveProperties</c> strictly additive.
/// </summary>
public sealed class ComponentHintsConfig
{
    public const long MaxHintsBytes = 64 * 1024;
    public const int MaxJsonDepth = 16;
    public const int MaxRules = 128;
    public const int MaxPropertiesPerRule = 64;
    public const int MaxExtraSensitivePerRule = 64;
    public const int MaxPatternChars = 256;
    public const string DefaultRelativePath = ".varia/component-hints.json";

    public static ComponentHintsConfig Empty { get; } = new([], configLoaded: false);

    public ComponentHintsConfig(IReadOnlyList<ComponentHintRule> rules, bool configLoaded = true)
    {
        ArgumentNullException.ThrowIfNull(rules);
        Rules = rules;
        ConfigLoaded = configLoaded;
    }

    public IReadOnlyList<ComponentHintRule> Rules { get; }
    public bool ConfigLoaded { get; }

    public string? ResolveLanguage(string? componentType, string? propertyName)
    {
        if (Rules.Count == 0 || string.IsNullOrWhiteSpace(componentType))
        {
            return null;
        }

        foreach (var rule in Rules)
        {
            if (rule.MatchesComponent(componentType)
                && rule.TryResolvePropertyLanguage(propertyName, out var language))
            {
                return language;
            }
        }

        return null;
    }

    public bool IsExtraSensitive(string? componentType, string? propertyName)
    {
        if (Rules.Count == 0 || string.IsNullOrWhiteSpace(propertyName))
        {
            return false;
        }

        foreach (var rule in Rules)
        {
            if (rule.MatchesComponent(componentType) && rule.IsExtraSensitiveProperty(propertyName))
            {
                return true;
            }
        }

        return false;
    }

    public string? ResolveDisplayName(string? componentType)
    {
        if (Rules.Count == 0 || string.IsNullOrWhiteSpace(componentType))
        {
            return null;
        }

        foreach (var rule in Rules)
        {
            if (rule.MatchesComponent(componentType) && !string.IsNullOrWhiteSpace(rule.DisplayName))
            {
                return rule.DisplayName;
            }
        }

        return null;
    }

    /// <summary>
    /// Resolves and loads <c>.varia/component-hints.json</c> from the project directory (when contained within
    /// <paramref name="solutionRoot"/>) or from <paramref name="solutionRoot"/> itself.
    /// Returns <see cref="Empty"/> when no hints file exists.
    /// </summary>
    public static ComponentHintsConfig LoadForWorkspace(string? solutionRoot, string? projectDirectory = null)
    {
        if (string.IsNullOrWhiteSpace(solutionRoot))
        {
            return Empty;
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);

        if (!string.IsNullOrWhiteSpace(projectDirectory))
        {
            var resolvedProjectDir = SsisPathGuard.ResolveContainedPath(canonicalRoot, projectDirectory);
            var projectHintsPath = SsisPathGuard.ResolveContainedPath(resolvedProjectDir, DefaultRelativePath);
            if (File.Exists(projectHintsPath))
            {
                return LoadFromResolvedPath(projectHintsPath);
            }
        }

        var rootHintsPath = SsisPathGuard.ResolveContainedPath(canonicalRoot, DefaultRelativePath);
        if (File.Exists(rootHintsPath))
        {
            return LoadFromResolvedPath(rootHintsPath);
        }

        return Empty;
    }

    /// <summary>
    /// Loads a component hints file strictly contained within <paramref name="solutionRoot"/>.
    /// Enforces pre-read <see cref="FileInfo.Length"/> &lt;= 64 KiB and <see cref="JsonDocumentOptions.MaxDepth"/> = 16.
    /// </summary>
    public static ComponentHintsConfig LoadFromFile(string solutionRoot, string relativePath = DefaultRelativePath)
    {
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var resolvedPath = SsisPathGuard.ResolveContainedPath(canonicalRoot, relativePath);
        if (!File.Exists(resolvedPath))
        {
            return Empty;
        }
        return LoadFromResolvedPath(resolvedPath);
    }

    public static ComponentHintsConfig Parse(string json)
    {
        ArgumentNullException.ThrowIfNull(json);
        return Parse(Encoding.UTF8.GetBytes(json));
    }

    public static ComponentHintsConfig Parse(ReadOnlySpan<byte> utf8Bytes)
    {
        if (utf8Bytes.Length > MaxHintsBytes)
        {
            throw new SsisCoreException(
                "TOO_LARGE",
                $"Component hints file exceeds the {MaxHintsBytes / 1024} KiB limit.");
        }

        if (utf8Bytes.Length >= 3 && utf8Bytes[0] == 0xEF && utf8Bytes[1] == 0xBB && utf8Bytes[2] == 0xBF)
        {
            utf8Bytes = utf8Bytes[3..];
        }

        try
        {
            var reader = new Utf8JsonReader(utf8Bytes, new JsonReaderOptions
            {
                MaxDepth = MaxJsonDepth,
                CommentHandling = JsonCommentHandling.Skip,
                AllowTrailingCommas = true,
            });
            using var doc = JsonDocument.ParseValue(ref reader);
            return ParseRoot(doc.RootElement);
        }
        catch (SsisCoreException)
        {
            throw;
        }
        catch (JsonException error)
        {
            throw new SsisCoreException(
                SsisErrorCodes.InvalidFormat,
                "Component hints JSON is invalid or exceeds maximum depth (16): " + error.Message,
                error);
        }
    }

    private static ComponentHintsConfig LoadFromResolvedPath(string resolvedPath)
    {
        var info = new FileInfo(resolvedPath);
        if (!info.Exists)
        {
            return Empty;
        }

        if ((info.Attributes & (FileAttributes.Directory | FileAttributes.Device)) != 0)
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Component hints path must be a regular file.");
        }

        if (info.Length > MaxHintsBytes)
        {
            throw new SsisCoreException(
                "TOO_LARGE",
                $"Component hints '{DefaultRelativePath}' ({info.Length:N0} bytes) exceeds the {MaxHintsBytes / 1024} KiB limit.");
        }

        using var fs = new FileStream(resolvedPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        var buffer = new byte[MaxHintsBytes + 1];
        var total = 0;
        while (total < buffer.Length)
        {
            var read = fs.Read(buffer, total, buffer.Length - total);
            if (read == 0) break;
            total += read;
        }

        if (total > MaxHintsBytes)
        {
            throw new SsisCoreException(
                "TOO_LARGE",
                $"Component hints '{DefaultRelativePath}' exceeds the {MaxHintsBytes / 1024} KiB limit.");
        }

        return Parse(buffer.AsSpan(0, total));
    }

    private static ComponentHintsConfig ParseRoot(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Component hints root must be a JSON object.");
        }

        if (root.TryGetProperty("schemaVersion", out var versionEl))
        {
            if (versionEl.ValueKind != JsonValueKind.Number || !versionEl.TryGetInt32(out var version) || version != 1)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Unsupported component-hints schemaVersion (expected 1).");
            }
        }

        var rules = new List<ComponentHintRule>();
        JsonElement listEl;
        if (root.TryGetProperty("components", out var compEl))
        {
            listEl = compEl;
        }
        else if (root.TryGetProperty("rules", out var rulesEl))
        {
            listEl = rulesEl;
        }
        else
        {
            return new ComponentHintsConfig(rules, configLoaded: true);
        }

        if (listEl.ValueKind != JsonValueKind.Array)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Component hints 'components'/'rules' must be a JSON array.");
        }

        foreach (var item in listEl.EnumerateArray())
        {
            if (rules.Count >= MaxRules)
            {
                throw new SsisCoreException(
                    SsisErrorCodes.InvalidFormat,
                    $"Component hints exceeds maximum of {MaxRules} rules.");
            }

            if (item.ValueKind != JsonValueKind.Object)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Each component hint rule must be a JSON object.");
            }

            // Reject regex keys explicitly so ReDoS patterns can never be introduced.
            if (item.TryGetProperty("matchRegex", out _) || item.TryGetProperty("regex", out _) || item.TryGetProperty("pattern", out _))
            {
                throw new SsisCoreException(
                    SsisErrorCodes.InvalidFormat,
                    "Regex matching is not permitted in .varia/component-hints.json; use 'matchExact' or 'matchPrefix'.");
            }

            var matchExact = ReadOptionalBoundedString(item, "matchExact");
            var matchPrefix = ReadOptionalBoundedString(item, "matchPrefix");
            if (string.IsNullOrEmpty(matchExact) && string.IsNullOrEmpty(matchPrefix))
            {
                throw new SsisCoreException(
                    SsisErrorCodes.InvalidFormat,
                    "Each component hint rule must specify 'matchExact' or 'matchPrefix'.");
            }

            var displayName = ReadOptionalBoundedString(item, "displayName");
            var rawDefaultLang = ReadOptionalBoundedString(item, "defaultLanguage");
            string? defaultLanguage = null;
            if (!string.IsNullOrEmpty(rawDefaultLang))
            {
                if (!SemanticDiffLanguages.TryNormalize(rawDefaultLang, out var normDefault))
                {
                    throw new SsisCoreException(
                        SsisErrorCodes.InvalidFormat,
                        $"Unsupported defaultLanguage '{rawDefaultLang}' in component hints.");
                }
                defaultLanguage = normDefault;
            }

            var propLanguages = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (item.TryGetProperty("propertyLanguages", out var propLangEl))
            {
                if (propLangEl.ValueKind != JsonValueKind.Object)
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "'propertyLanguages' must be a JSON object.");
                }

                var propCount = 0;
                foreach (var prop in propLangEl.EnumerateObject())
                {
                    if (++propCount > MaxPropertiesPerRule)
                    {
                        throw new SsisCoreException(
                            SsisErrorCodes.InvalidFormat,
                            $"'propertyLanguages' exceeds maximum of {MaxPropertiesPerRule} entries per rule.");
                    }

                    var propKey = prop.Name.Trim();
                    if (propKey.Length == 0 || propKey.Length > MaxPatternChars)
                    {
                        throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Property hint key must be 1-256 characters.");
                    }
                    if (prop.Value.ValueKind != JsonValueKind.String
                        || !SemanticDiffLanguages.TryNormalize(prop.Value.GetString(), out var normLang))
                    {
                        throw new SsisCoreException(
                            SsisErrorCodes.InvalidFormat,
                            $"Unsupported language for property hint '{propKey}'.");
                    }
                    propLanguages[propKey] = normLang;
                }
            }

            var extraSensitive = new List<string>();
            if (item.TryGetProperty("extraSensitiveProperties", out var extraSensEl))
            {
                if (extraSensEl.ValueKind != JsonValueKind.Array)
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "'extraSensitiveProperties' must be a JSON array.");
                }

                foreach (var sensItem in extraSensEl.EnumerateArray())
                {
                    if (extraSensitive.Count >= MaxExtraSensitivePerRule)
                    {
                        throw new SsisCoreException(
                            SsisErrorCodes.InvalidFormat,
                            $"'extraSensitiveProperties' exceeds maximum of {MaxExtraSensitivePerRule} entries per rule.");
                    }
                    if (sensItem.ValueKind != JsonValueKind.String)
                    {
                        throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "'extraSensitiveProperties' entries must be strings.");
                    }
                    var val = sensItem.GetString()?.Trim() ?? string.Empty;
                    if (val.Length == 0 || val.Length > MaxPatternChars)
                    {
                        throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "'extraSensitiveProperties' entries must be 1-256 characters.");
                    }
                    extraSensitive.Add(val);
                }
            }

            rules.Add(new ComponentHintRule(
                MatchExact: matchExact,
                MatchPrefix: matchPrefix,
                DisplayName: displayName,
                DefaultLanguage: defaultLanguage,
                PropertyLanguages: propLanguages,
                ExtraSensitiveProperties: extraSensitive));
        }

        return new ComponentHintsConfig(rules, configLoaded: true);
    }

    private static string? ReadOptionalBoundedString(JsonElement obj, string propertyName)
    {
        if (!obj.TryGetProperty(propertyName, out var el) || el.ValueKind == JsonValueKind.Null)
        {
            return null;
        }
        if (el.ValueKind != JsonValueKind.String)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Component hint property '{propertyName}' must be a string.");
        }
        var value = el.GetString()?.Trim();
        if (string.IsNullOrEmpty(value))
        {
            return null;
        }
        if (value.Length > MaxPatternChars)
        {
            throw new SsisCoreException(
                SsisErrorCodes.InvalidFormat,
                $"Component hint property '{propertyName}' exceeds {MaxPatternChars} characters.");
        }
        return value;
    }
}
