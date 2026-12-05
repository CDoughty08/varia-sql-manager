using System.Text.Json;

namespace Varia.Ssis.Core.Diagnostics;

public enum LinterSeverity
{
    Error = 0,
    Warning = 1,
    Info = 2,
    Off = 3,
}

public sealed record LinterRuleDescriptor(
    string Code,
    string Title,
    LinterSeverity DefaultSeverity,
    string Description);

public sealed record LinterDiagnostic(
    string Code,
    string Severity,
    string Source,
    string Message,
    string? NodeId = null,
    string? RefId = null,
    string? ObjectName = null,
    string? Surface = null,
    string? ParentTaskId = null,
    string? RuleTitle = null);

public sealed record SsisLintResult(
    IReadOnlyList<LinterDiagnostic> Diagnostics,
    int ErrorCount,
    int WarningCount,
    int InfoCount,
    bool Truncated,
    bool ConfigLoaded,
    int RulesEvaluated);

/// <summary>
/// Bounded loader for optional <c>.varia/linter.json</c> configuration files.
/// Validates path containment via <see cref="SsisPathGuard"/>, checks <see cref="FileInfo.Length"/>
/// against <see cref="MaxConfigBytes"/> (32 KiB) BEFORE reading, and parses JSON with
/// <see cref="JsonDocumentOptions.MaxDepth"/> = 16.
/// </summary>
public sealed class LinterConfig
{
    public const long MaxConfigBytes = 32 * 1024;
    public const int MaxJsonDepth = 16;
    public const int MaxRuleOverrides = 64;
    public const string DefaultRelativePath = ".varia/linter.json";

    public static LinterConfig Default { get; } = new(new Dictionary<string, LinterSeverity>(StringComparer.OrdinalIgnoreCase), configLoaded: false);

    private readonly Dictionary<string, LinterSeverity> ruleSeverities;

    public LinterConfig(IReadOnlyDictionary<string, LinterSeverity> ruleSeverities, bool configLoaded = true)
    {
        ArgumentNullException.ThrowIfNull(ruleSeverities);
        this.ruleSeverities = new Dictionary<string, LinterSeverity>(ruleSeverities, StringComparer.OrdinalIgnoreCase);
        ConfigLoaded = configLoaded;
    }

    public bool ConfigLoaded { get; }

    public IReadOnlyDictionary<string, LinterSeverity> RuleSeverities => ruleSeverities;

    public bool HasOverride(string code) => ruleSeverities.ContainsKey(code);

    public LinterSeverity ResolveSeverity(string code, LinterSeverity defaultSeverity) =>
        ruleSeverities.TryGetValue(code, out var configured) ? configured : defaultSeverity;

    public static string FormatSeverity(LinterSeverity severity) => severity switch
    {
        LinterSeverity.Error => "error",
        LinterSeverity.Warning => "warning",
        LinterSeverity.Info => "info",
        LinterSeverity.Off => "off",
        _ => "warning",
    };

    public static bool TryParseSeverity(string? raw, out LinterSeverity severity)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            severity = default;
            return false;
        }

        switch (raw.Trim().ToLowerInvariant())
        {
            case "error":
                severity = LinterSeverity.Error;
                return true;
            case "warning":
            case "warn":
                severity = LinterSeverity.Warning;
                return true;
            case "info":
                severity = LinterSeverity.Info;
                return true;
            case "off":
            case "none":
            case "disabled":
                severity = LinterSeverity.Off;
                return true;
            default:
                severity = default;
                return false;
        }
    }

    /// <summary>
    /// Resolves and loads <c>.varia/linter.json</c> from the project directory (when contained within
    /// <paramref name="solutionRoot"/>) or from <paramref name="solutionRoot"/> itself.
    /// Returns <see cref="Default"/> when no config file exists.
    /// </summary>
    public static LinterConfig LoadForWorkspace(string? solutionRoot, string? projectDirectory = null)
    {
        if (string.IsNullOrWhiteSpace(solutionRoot))
        {
            return Default;
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);

        if (!string.IsNullOrWhiteSpace(projectDirectory))
        {
            var resolvedProjectDir = SsisPathGuard.ResolveContainedPath(canonicalRoot, projectDirectory);
            var projectConfigPath = SsisPathGuard.ResolveContainedPath(resolvedProjectDir, DefaultRelativePath);
            if (File.Exists(projectConfigPath))
            {
                return LoadFromResolvedPath(projectConfigPath);
            }
        }

        var rootConfigPath = SsisPathGuard.ResolveContainedPath(canonicalRoot, DefaultRelativePath);
        if (File.Exists(rootConfigPath))
        {
            return LoadFromResolvedPath(rootConfigPath);
        }

        return Default;
    }

    /// <summary>
    /// Loads a linter configuration file strictly contained within <paramref name="solutionRoot"/>.
    /// Enforces pre-read <see cref="FileInfo.Length"/> &lt;= 32 KiB and <see cref="JsonDocumentOptions.MaxDepth"/> = 16.
    /// </summary>
    public static LinterConfig LoadFromFile(string solutionRoot, string relativePath = DefaultRelativePath)
    {
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var resolvedPath = SsisPathGuard.ResolveContainedPath(canonicalRoot, relativePath);
        if (!File.Exists(resolvedPath))
        {
            return Default;
        }
        return LoadFromResolvedPath(resolvedPath);
    }

    public static LinterConfig Parse(ReadOnlySpan<byte> utf8Bytes)
    {
        if (utf8Bytes.Length > MaxConfigBytes)
        {
            throw new SsisCoreException(
                "TOO_LARGE",
                $"Linter configuration exceeds the {MaxConfigBytes / 1024} KiB limit.");
        }

        // Strip optional UTF-8 BOM (EF BB BF) commonly written by Windows editors.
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
                "Linter configuration JSON is invalid or exceeds maximum depth (16): " + error.Message,
                error);
        }
    }

    public static LinterConfig Parse(string json)
    {
        ArgumentNullException.ThrowIfNull(json);
        var bytes = System.Text.Encoding.UTF8.GetBytes(json);
        return Parse(bytes);
    }

    private static LinterConfig LoadFromResolvedPath(string resolvedPath)
    {
        var info = new FileInfo(resolvedPath);
        if (!info.Exists)
        {
            return Default;
        }

        if (info.Length > MaxConfigBytes)
        {
            throw new SsisCoreException(
                "TOO_LARGE",
                $"Linter configuration '{DefaultRelativePath}' ({info.Length:N0} bytes) exceeds the {MaxConfigBytes / 1024} KiB limit.");
        }

        // Read bounded bytes even if the file grows concurrently on disk after the FileInfo check.
        using var fs = new FileStream(resolvedPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        var buffer = new byte[MaxConfigBytes + 1];
        var total = 0;
        while (total < buffer.Length)
        {
            var read = fs.Read(buffer, total, buffer.Length - total);
            if (read == 0) break;
            total += read;
        }

        if (total > MaxConfigBytes)
        {
            throw new SsisCoreException(
                "TOO_LARGE",
                $"Linter configuration '{DefaultRelativePath}' exceeds the {MaxConfigBytes / 1024} KiB limit.");
        }

        return Parse(buffer.AsSpan(0, total));
    }

    private static LinterConfig ParseRoot(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Linter configuration root must be a JSON object.");
        }

        var overrides = new Dictionary<string, LinterSeverity>(StringComparer.OrdinalIgnoreCase);

        if (root.TryGetProperty("rules", out var rulesEl))
        {
            if (rulesEl.ValueKind != JsonValueKind.Object)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Linter configuration 'rules' property must be a JSON object.");
            }

            var count = 0;
            foreach (var prop in rulesEl.EnumerateObject())
            {
                if (++count > MaxRuleOverrides)
                {
                    throw new SsisCoreException(
                        SsisErrorCodes.InvalidFormat,
                        $"Linter configuration exceeds maximum of {MaxRuleOverrides} rule entries.");
                }

                var code = prop.Name.Trim();
                if (code.Length == 0 || code.Length > 32)
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Linter rule code must be 1–32 characters.");
                }

                string? rawSeverity = null;
                if (prop.Value.ValueKind == JsonValueKind.String)
                {
                    rawSeverity = prop.Value.GetString();
                }
                else if (prop.Value.ValueKind == JsonValueKind.Object
                    && prop.Value.TryGetProperty("severity", out var sevProp)
                    && sevProp.ValueKind == JsonValueKind.String)
                {
                    rawSeverity = sevProp.GetString();
                }

                if (!TryParseSeverity(rawSeverity, out var parsed))
                {
                    throw new SsisCoreException(
                        SsisErrorCodes.InvalidFormat,
                        $"Linter rule '{code}' specifies invalid severity (expected error, warning, info, or off).");
                }

                overrides[code] = parsed;
            }
        }

        return new LinterConfig(overrides, configLoaded: true);
    }
}
