using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Expressions;

namespace Varia.Ssis.Core.Search;

/// <summary>Hard safety and responsiveness bounds for SSIS Solution Search &amp; Find All References.</summary>
public static class SsisSearchLimits
{
    public const int MaxFiles = 2_000;
    public const int MaxMatches = 500;
    public const int MaxSnippetChars = 240;
    public const int MaxPatternChars = 256;
    public const int MaxScriptFileBytes = 2 * 1024 * 1024;
    public const int MaxEntriesPerSnapshot = 50_000;
    public const int MaxDirectoriesPerProject = 4_000;
    public const int MaxTargetsPerRequest = 128;
    public const int MaxMatchesPerEntry = 50;
    public static readonly TimeSpan RegexTimeout = TimeSpan.FromMilliseconds(250);
}

public static class SsisSearchCategories
{
    public const string Sql = "sql";
    public const string Expressions = "expressions";
    public const string Variables = "variables";
    public const string Connections = "connections";
    public const string Scripts = "scripts";
    public const string Components = "components";

    public static readonly IReadOnlyList<string> All =
    [
        Sql,
        Expressions,
        Variables,
        Connections,
        Scripts,
        Components,
    ];

    private static readonly HashSet<string> ValidSet = new(All, StringComparer.Ordinal);

    public static bool IsValid(string? category) =>
        !string.IsNullOrEmpty(category) && ValidSet.Contains(category);
}

public static class SsisSearchSurfaces
{
    public const string ControlFlow = "controlFlow";
    public const string DataFlow = "dataFlow";
    public const string EventHandlers = "eventHandlers";
    public const string Variables = "variables";
    public const string ProjectParams = "projectParams";
    public const string Connections = "connections";
    public const string Script = "script";
}

public static class SsisReferenceKinds
{
    public const string Declaration = "declaration";
    public const string Expression = "expression";
    public const string Sql = "sql";
    public const string ConnectionBinding = "connectionBinding";
    public const string VariableBinding = "variableBinding";
    public const string Script = "script";
    public const string Component = "component";
}

public static class SsisSymbolKinds
{
    public const string Auto = "auto";
    public const string Variable = "variable";
    public const string Parameter = "parameter";
    public const string Connection = "connection";
    public const string Table = "table";
    public const string Component = "component";

    private static readonly HashSet<string> ValidSet = new(StringComparer.Ordinal)
    {
        Auto, Variable, Parameter, Connection, Table, Component,
    };

    public static bool IsValid(string? kind) =>
        !string.IsNullOrEmpty(kind) && ValidSet.Contains(kind);
}

public sealed record SsisSearchProjectSource(
    string ProjectKey,
    string ProjectName,
    string RootPath,
    string ProjectPath,
    string? Password = null,
    bool Locked = false,
    bool Unloaded = false);

public sealed record SsisSearchStandaloneSource(
    string RootPath,
    string PackagePath,
    string PackageName,
    string? Password = null,
    bool Locked = false);

public sealed record SsisSemanticSymbolRef(
    string Kind,
    string Namespace,
    string Name,
    string RawText,
    string ReferenceKind,
    int Offset,
    int Length);

public sealed record SsisIndexedEntry(
    string Category,
    string ProjectKey,
    string ProjectName,
    string? PackageRelativePath,
    string? PackageName,
    string Surface,
    string? NodeId,
    string? ParentTaskId,
    string? ScriptRelativePath,
    string SymbolName,
    string LocationLabel,
    string SearchableText,
    string? DeclarationKind,
    string? DeclarationNamespace,
    string? DeclarationName,
    string? DeclarationId,
    IReadOnlyList<SsisSemanticSymbolRef> SymbolRefs);

public sealed class SsisSolutionSearchSnapshot(
    string cacheKey,
    IReadOnlyList<SsisIndexedEntry> entries,
    IReadOnlyList<string> lockedProjectsSkipped,
    int filesIndexed,
    bool filesTruncated,
    DateTimeOffset builtAtUtc)
{
    public string CacheKey { get; } = cacheKey;
    public IReadOnlyList<SsisIndexedEntry> Entries { get; } = entries;
    public IReadOnlyList<string> LockedProjectsSkipped { get; } = lockedProjectsSkipped;
    public int FilesIndexed { get; } = filesIndexed;
    public bool FilesTruncated { get; } = filesTruncated;
    public DateTimeOffset BuiltAtUtc { get; } = builtAtUtc;
}

public sealed record SsisSolutionSearchQuery(
    string Pattern,
    IReadOnlyList<string>? Categories = null,
    string? ProjectKey = null,
    bool CaseSensitive = false,
    bool WholeWord = false,
    bool UseRegex = false,
    int? MaxMatches = null,
    TimeSpan? RegexTimeout = null);

public sealed record SsisFindReferencesQuery(
    string SymbolName,
    string SymbolKind = SsisSymbolKinds.Auto,
    string? ProjectKey = null,
    int? MaxMatches = null);

public sealed record SsisSearchMatch(
    string Category,
    string ProjectKey,
    string ProjectName,
    string? PackageRelativePath,
    string? PackageName,
    string Surface,
    string? NodeId,
    string? ParentTaskId,
    string? ScriptRelativePath,
    int Line,
    int Column,
    string SymbolName,
    string LocationLabel,
    string Snippet,
    int MatchStart,
    int MatchLength,
    string? ReferenceKind = null);

public sealed record SsisSolutionSearchResult(
    IReadOnlyList<SsisSearchMatch> Matches,
    int TotalMatches,
    bool Truncated,
    bool TimedOut,
    int FilesIndexed,
    bool FilesTruncated,
    bool FromCache,
    IReadOnlyList<string> LockedProjectsSkipped,
    long ElapsedMs,
    string? NormalizedSymbol = null,
    string? SymbolKind = null);

/// <summary>
/// Cross-platform, ReDoS-safe, secret-redacting solution search and semantic Find All References engine for SSIS Studio.
/// Indexes Execute SQL statements, Data Flow OpenRowset/SqlCommand/SqlCommandVariable properties,
/// PropertyExpressions/constraint/derived-column expressions (via <see cref="SsisExpressionParser"/>),
/// Project.params, Package Parameters/Variables, Connection Managers, Components, and externalized C# scripts.
/// </summary>
public static class SsisSolutionSearchEngine
{
    private static readonly HashSet<string> SqlComponentPropertyNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "SqlCommand",
        "OpenRowset",
        "TableOrViewName",
        "SqlStatementSource",
    };

    private static readonly HashSet<string> SqlVariablePropertyNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "SqlCommandVariable",
        "OpenRowsetVariable",
        "TableOrViewNameVariable",
    };

    private static readonly HashSet<string> ExpressionPropertyNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "Expression",
        "FriendlyExpression",
        "EvaluationExpression",
    };

    private static readonly HashSet<string> ScriptVariablePropertyNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "ReadOnlyVariables",
        "ReadWriteVariables",
    };

    private static readonly Regex SqlTableRefRegex = new(
        @"\b(?:FROM|JOIN|INTO|UPDATE|TABLE|EXEC(?:UTE)?)\s+((?:\[[^\]]+\]|""[^""]+""|[A-Za-z_@#][A-Za-z0-9_$@#]*)(?:\s*\.\s*(?:\[[^\]]+\]|""[^""]+""|[A-Za-z_@#][A-Za-z0-9_$@#]*)){0,2})",
        RegexOptions.IgnoreCase | RegexOptions.NonBacktracking | RegexOptions.CultureInvariant,
        SsisSearchLimits.RegexTimeout);

    private static readonly Regex ScriptDtsVarRegex = new(
        @"Dts\s*\.\s*Variables\s*\[\s*""([^""]{1,200})""\s*\]",
        RegexOptions.NonBacktracking | RegexOptions.CultureInvariant,
        SsisSearchLimits.RegexTimeout);

    private static readonly Regex ScriptDtsConnRegex = new(
        @"Dts\s*\.\s*Connections\s*\[\s*""([^""]{1,200})""\s*\]",
        RegexOptions.NonBacktracking | RegexOptions.CultureInvariant,
        SsisSearchLimits.RegexTimeout);

    private static readonly Regex ScriptVariablesMemberRegex = new(
        @"\bVariables\s*\.\s*([A-Za-z_][A-Za-z0-9_]{0,127})\b",
        RegexOptions.NonBacktracking | RegexOptions.CultureInvariant,
        SsisSearchLimits.RegexTimeout);

    private static readonly Regex InlineConnectionSecretRegex = new(
        @"(?<key>\b(?:[A-Za-z0-9_ ]*(?:Password|Pwd|Passphrase|SecretKey|Secret_Key|Secret|ApiKey|Api\s+Key|API_KEY|AccessKey|Access\s+Key|AccountKey|Account\s+Key|PrivateKey|Private\s+Key|SharedAccessKey|Shared\s+Access\s+Key|SharedAccessSignature|Shared\s+Access\s+Signature|Token))\s*=\s*)(?<val>\{(?:\}\}|[^}\r\n])*\}|'(?:''|[^'\r\n])*'|\\""(?:\\\\|\\""|[^""\r\n])*\\""|[^;""\r\n]+)",
        RegexOptions.IgnoreCase | RegexOptions.NonBacktracking | RegexOptions.CultureInvariant,
        SsisSearchLimits.RegexTimeout);

    /// <summary>
    /// Redacts inline secret connection-string key/value pairs inside SSIS expression text (such as
    /// <c>PropertyExpression[ConnectionString]</c>) while preserving SSIS variable/parameter reference syntax.
    /// </summary>
    public static string RedactInlineConnectionSecrets(string? text)
    {
        if (string.IsNullOrEmpty(text)) return string.Empty;
        try
        {
            return InlineConnectionSecretRegex.Replace(text, "${key}[REDACTED]");
        }
        catch (RegexMatchTimeoutException)
        {
            return "[REDACTED]";
        }
    }

    /// <summary>
    /// Strips all secret credential key/value pairs from a semicolon-delimited connection string using
    /// the unified brace-aware and quote-aware <see cref="ConnectionStringSanitizer"/>.
    /// </summary>
    public static string SanitizeConnectionStringForSearch(string? connectionString) =>
        string.IsNullOrEmpty(connectionString)
            ? string.Empty
            : ConnectionStringSanitizer.StripSensitiveKeys(connectionString);

    /// <summary>
    /// Computes a deterministic cache key for a set of project targets, unlocked states, and on-disk file
    /// modification timestamps/sizes so external edits (e.g. <c>git pull</c>) invalidate stale snapshots automatically.
    /// </summary>
    public static string ComputeCacheKey(
        IReadOnlyList<SsisSearchProjectSource> projects,
        SsisSearchStandaloneSource? standalone)
    {
        var sb = new StringBuilder(512);
        var sharedRootsChecked = new HashSet<string>(OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
        foreach (var p in projects.OrderBy(p => p.ProjectKey, StringComparer.OrdinalIgnoreCase))
        {
            sb.Append("P|")
                .Append(p.ProjectKey).Append('|')
                .Append(p.ProjectPath).Append('|')
                .Append(p.Locked ? 'L' : 'U').Append('|')
                .Append(p.Unloaded ? 'X' : 'A').Append('|')
                .Append(!string.IsNullOrEmpty(p.Password) ? 'K' : 'N').Append('|');
            if (!p.Unloaded)
            {
                AppendProjectDiskFingerprint(sb, p.RootPath, p.ProjectPath, sharedRootsChecked);
            }
            sb.Append('\n');
        }
        if (standalone is not null)
        {
            sb.Append("S|")
                .Append(standalone.PackagePath).Append('|')
                .Append(standalone.Locked ? 'L' : 'U').Append('|')
                .Append(!string.IsNullOrEmpty(standalone.Password) ? 'K' : 'N').Append('|');
            AppendStandaloneDiskFingerprint(sb, standalone.RootPath, standalone.PackagePath);
            sb.Append('\n');
        }
        return sb.ToString();
    }

    private static void AppendProjectDiskFingerprint(
        StringBuilder sb,
        string rootPath,
        string projectPath,
        HashSet<string> sharedRootsChecked)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(rootPath) || string.IsNullOrWhiteSpace(projectPath)) return;
            if (!SsisPathGuard.TryResolveContainedPath(rootPath, projectPath, out var resolvedDtproj, out _)) return;
            var canonicalRoot = SsisPathGuard.CanonicalizeRoot(rootPath);
            AppendFileStamp(sb, "dtproj", resolvedDtproj);

            var projDir = Path.GetDirectoryName(resolvedDtproj);
            if (string.IsNullOrEmpty(projDir) || !Directory.Exists(projDir)) return;

            var paramsPath = Path.Combine(projDir, "Project.params");
            if (File.Exists(paramsPath) && SsisPathGuard.TryResolveContainedPath(canonicalRoot, paramsPath, out var safeParams, out _))
            {
                AppendFileStamp(sb, "params", safeParams);
            }

            AppendDirectoryStamps(sb, canonicalRoot, projDir, "*.dtsx", maxFiles: 256, recursive: true);
            AppendDirectoryStamps(sb, canonicalRoot, projDir, "*.conmgr", maxFiles: 256, recursive: false);
            var variaDir = Path.Combine(projDir, ".varia");
            if (Directory.Exists(variaDir))
            {
                AppendDirectoryStamps(sb, canonicalRoot, variaDir, "*.varia.json", maxFiles: 256, recursive: false);
            }
            var scriptsDir = Path.Combine(projDir, "scripts");
            if (Directory.Exists(scriptsDir))
            {
                AppendScriptDirectoryStamps(sb, canonicalRoot, scriptsDir, maxFiles: 512);
            }
            if (sharedRootsChecked.Add(canonicalRoot))
            {
                var sharedDir = Path.Combine(canonicalRoot, "shared-scripts");
                if (Directory.Exists(sharedDir))
                {
                    AppendScriptDirectoryStamps(sb, canonicalRoot, sharedDir, maxFiles: 512);
                }
            }
        }
        catch (Exception ex) when (ex is SsisCoreException or IOException or UnauthorizedAccessException)
        {
            sb.Append("err;");
        }
    }

    private static void AppendStandaloneDiskFingerprint(StringBuilder sb, string rootPath, string packagePath)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(rootPath) || string.IsNullOrWhiteSpace(packagePath)) return;
            if (!SsisPathGuard.TryResolveContainedPath(rootPath, packagePath, out var resolvedPkg, out _)) return;
            AppendFileStamp(sb, "pkg", resolvedPkg);
            var canonicalRoot = SsisPathGuard.CanonicalizeRoot(rootPath);
            var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
            if (File.Exists(sidecarPath))
            {
                AppendFileStamp(sb, "sidecar", sidecarPath);
            }
        }
        catch (Exception ex) when (ex is SsisCoreException or IOException or UnauthorizedAccessException)
        {
            sb.Append("err;");
        }
    }

    private static void AppendDirectoryStamps(
        StringBuilder sb,
        string canonicalRoot,
        string dir,
        string pattern,
        int maxFiles,
        bool recursive)
    {
        var count = 0;
        var queue = new Queue<(string Path, int Depth)>();
        queue.Enqueue((dir, 0));
        while (queue.Count > 0 && count < maxFiles)
        {
            var (cur, depth) = queue.Dequeue();
            IEnumerable<string> files;
            try { files = Directory.EnumerateFiles(cur, pattern, SearchOption.TopDirectoryOnly); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { continue; }

            foreach (var f in files.OrderBy(static p => p, StringComparer.OrdinalIgnoreCase))
            {
                if (count >= maxFiles) break;
                if (!SsisPathGuard.TryResolveContainedPath(canonicalRoot, f, out var safe, out _)) continue;
                AppendFileStamp(sb, Path.GetRelativePath(canonicalRoot, safe), safe);
                count++;
            }

            if (!recursive || depth >= 4) continue;
            IEnumerable<string> subs;
            try { subs = Directory.EnumerateDirectories(cur, "*", SearchOption.TopDirectoryOnly); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { continue; }

            foreach (var sub in subs.OrderBy(static d => d, StringComparer.OrdinalIgnoreCase))
            {
                var name = Path.GetFileName(sub);
                if (name.Equals(".git", StringComparison.OrdinalIgnoreCase)
                    || name.Equals("bin", StringComparison.OrdinalIgnoreCase)
                    || name.Equals("obj", StringComparison.OrdinalIgnoreCase)
                    || name.Equals(".varia", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (SsisPathGuard.TryResolveContainedPath(canonicalRoot, sub, out var safeSub, out _))
                {
                    queue.Enqueue((safeSub, depth + 1));
                }
            }
        }
    }

    private static void AppendScriptDirectoryStamps(StringBuilder sb, string canonicalRoot, string dir, int maxFiles)
    {
        var count = 0;
        var queue = new Queue<(string Path, int Depth)>();
        queue.Enqueue((dir, 0));
        while (queue.Count > 0 && count < maxFiles)
        {
            var (cur, depth) = queue.Dequeue();
            IEnumerable<string> files;
            try { files = Directory.EnumerateFiles(cur, "*", SearchOption.TopDirectoryOnly); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { continue; }

            foreach (var f in files.OrderBy(static p => p, StringComparer.OrdinalIgnoreCase))
            {
                if (count >= maxFiles) break;
                if (!f.EndsWith(".cs", StringComparison.OrdinalIgnoreCase)
                    && !f.EndsWith(".vb", StringComparison.OrdinalIgnoreCase)
                    && !f.EndsWith("varia.script.json", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (!SsisPathGuard.TryResolveContainedPath(canonicalRoot, f, out var safe, out _)) continue;
                AppendFileStamp(sb, Path.GetRelativePath(canonicalRoot, safe), safe);
                count++;
            }

            if (depth >= 6) continue;
            IEnumerable<string> subs;
            try { subs = Directory.EnumerateDirectories(cur, "*", SearchOption.TopDirectoryOnly); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { continue; }

            foreach (var sub in subs.OrderBy(static d => d, StringComparer.OrdinalIgnoreCase))
            {
                var name = Path.GetFileName(sub);
                if (name.Equals(".git", StringComparison.OrdinalIgnoreCase)
                    || name.Equals("bin", StringComparison.OrdinalIgnoreCase)
                    || name.Equals("obj", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (SsisPathGuard.TryResolveContainedPath(canonicalRoot, sub, out var safeSub, out _))
                {
                    queue.Enqueue((safeSub, depth + 1));
                }
            }
        }
    }

    private static void AppendFileStamp(StringBuilder sb, string label, string path)
    {
        try
        {
            var info = new FileInfo(path);
            if (!info.Exists) return;
            sb.Append(label).Append(':')
                .Append(info.Length.ToString(CultureInfo.InvariantCulture)).Append(':')
                .Append(info.LastWriteTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture)).Append(';');
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Ignore unreadable file metadata.
        }
    }

    /// <summary>
    /// Builds a bounded, secret-redacted in-memory search snapshot for the given SSIS workspace projects or standalone package.
    /// </summary>
    public static SsisSolutionSearchSnapshot BuildSnapshot(
        string cacheKey,
        IReadOnlyList<SsisSearchProjectSource> projects,
        SsisSearchStandaloneSource? standalone = null,
        ISsisPasswordCrypto? crypto = null,
        CancellationToken token = default,
        int? maxEntries = null) =>
        BuildSnapshotCore(
            cacheKey,
            projects,
            standalone,
            crypto,
            Math.Clamp(maxEntries ?? SsisSearchLimits.MaxEntriesPerSnapshot, 1, SsisSearchLimits.MaxEntriesPerSnapshot),
            token);

    internal static SsisSolutionSearchSnapshot BuildSnapshotCore(
        string cacheKey,
        IReadOnlyList<SsisSearchProjectSource> projects,
        SsisSearchStandaloneSource? standalone,
        ISsisPasswordCrypto? crypto,
        int maxEntries,
        CancellationToken token)
    {
        ArgumentNullException.ThrowIfNull(projects);
        var activeCrypto = crypto ?? SsisPasswordCrypto.Default;
        var builder = new SnapshotBuilder(activeCrypto, Math.Max(1, maxEntries), token);

        foreach (var project in projects.Take(SsisSearchLimits.MaxTargetsPerRequest))
        {
            token.ThrowIfCancellationRequested();
            builder.IndexProject(project);
        }

        if (standalone is not null)
        {
            token.ThrowIfCancellationRequested();
            builder.IndexStandalone(standalone);
        }

        return builder.Build(cacheKey);
    }

    /// <summary>
    /// Executes a bounded, ReDoS-safe (<see cref="RegexOptions.NonBacktracking"/> + 250 ms timeout) Find in Solution query
    /// against a cached <see cref="SsisSolutionSearchSnapshot"/>.
    /// </summary>
    public static SsisSolutionSearchResult Search(
        SsisSolutionSearchSnapshot snapshot,
        SsisSolutionSearchQuery query,
        bool fromCache = false,
        CancellationToken token = default)
    {
        ArgumentNullException.ThrowIfNull(snapshot);
        ArgumentNullException.ThrowIfNull(query);
        token.ThrowIfCancellationRequested();

        var sw = Stopwatch.StartNew();
        var pattern = query.Pattern ?? string.Empty;
        if (pattern.Length > SsisSearchLimits.MaxPatternChars)
        {
            throw new SsisCoreException(
                SsisErrorCodes.InvalidFormat,
                $"Search pattern exceeds the maximum length of {SsisSearchLimits.MaxPatternChars} characters.");
        }
        if (pattern.Contains('\0'))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Search pattern contains an invalid NUL character.");
        }

        if (string.IsNullOrWhiteSpace(pattern))
        {
            return new SsisSolutionSearchResult(
                [],
                0,
                Truncated: false,
                TimedOut: false,
                snapshot.FilesIndexed,
                snapshot.FilesTruncated,
                fromCache,
                snapshot.LockedProjectsSkipped,
                sw.ElapsedMilliseconds);
        }

        HashSet<string>? categorySet = null;
        if (query.Categories is { Count: > 0 })
        {
            categorySet = new HashSet<string>(StringComparer.Ordinal);
            foreach (var cat in query.Categories)
            {
                if (!SsisSearchCategories.IsValid(cat))
                {
                    throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Unsupported SSIS search category '{cat}'.");
                }
                categorySet.Add(cat);
            }
        }

        var maxMatches = Math.Clamp(query.MaxMatches ?? SsisSearchLimits.MaxMatches, 1, SsisSearchLimits.MaxMatches);
        var effectiveTimeout = query.RegexTimeout is { } custom && custom > TimeSpan.Zero && custom < SsisSearchLimits.RegexTimeout
            ? custom
            : SsisSearchLimits.RegexTimeout;

        Regex? regex = null;
        if (query.UseRegex)
        {
            var options = RegexOptions.NonBacktracking | RegexOptions.CultureInvariant;
            if (!query.CaseSensitive) options |= RegexOptions.IgnoreCase;
            try
            {
                regex = new Regex(pattern, options, effectiveTimeout);
            }
            catch (Exception ex) when (ex is ArgumentException or NotSupportedException)
            {
                throw new SsisCoreException(
                    "INVALID_REGEX",
                    $"Invalid or unsupported regular expression pattern: {ex.Message}");
            }
        }

        var comparison = query.CaseSensitive ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase;
        var matches = new List<SsisSearchMatch>(Math.Min(maxMatches, 64));
        var truncated = false;
        var timedOut = false;

        foreach (var entry in snapshot.Entries)
        {
            token.ThrowIfCancellationRequested();

            if (categorySet is not null && !categorySet.Contains(entry.Category)) continue;
            if (!string.IsNullOrEmpty(query.ProjectKey)
                && !entry.ProjectKey.Equals(query.ProjectKey, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            if (string.IsNullOrEmpty(entry.SearchableText)) continue;

            if (regex is not null)
            {
                var foundInEntry = 0;
                try
                {
                    foreach (Match m in regex.Matches(entry.SearchableText))
                    {
                        token.ThrowIfCancellationRequested();
                        if (m.Length == 0) continue;
                        if (query.WholeWord && !IsWholeWordMatch(entry.SearchableText, m.Index, m.Length)) continue;
                        if (matches.Count >= maxMatches)
                        {
                            truncated = true;
                            break;
                        }
                        matches.Add(CreateMatch(entry, m.Index, m.Length, referenceKind: null));
                        foundInEntry++;
                        if (foundInEntry >= SsisSearchLimits.MaxMatchesPerEntry) break;
                    }
                }
                catch (RegexMatchTimeoutException)
                {
                    timedOut = true;
                    continue;
                }

                if (truncated) break;
            }
            else
            {
                var startAt = 0;
                var foundInEntry = 0;
                while (startAt < entry.SearchableText.Length)
                {
                    token.ThrowIfCancellationRequested();
                    var idx = entry.SearchableText.IndexOf(pattern, startAt, comparison);
                    if (idx < 0) break;

                    if (query.WholeWord && !IsWholeWordMatch(entry.SearchableText, idx, pattern.Length))
                    {
                        startAt = idx + 1;
                        continue;
                    }

                    if (matches.Count >= maxMatches)
                    {
                        truncated = true;
                        break;
                    }

                    matches.Add(CreateMatch(entry, idx, pattern.Length, referenceKind: null));
                    foundInEntry++;
                    if (foundInEntry >= SsisSearchLimits.MaxMatchesPerEntry) break;
                    startAt = idx + Math.Max(1, pattern.Length);
                }

                if (truncated) break;
            }
        }

        sw.Stop();
        return new SsisSolutionSearchResult(
            matches,
            matches.Count,
            truncated,
            timedOut,
            snapshot.FilesIndexed,
            snapshot.FilesTruncated,
            fromCache,
            snapshot.LockedProjectsSkipped,
            sw.ElapsedMilliseconds);
    }

    /// <summary>
    /// Executes semantic Find All References across a cached <see cref="SsisSolutionSearchSnapshot"/> for a variable,
    /// parameter, connection manager, SQL table/object, or component.
    /// </summary>
    public static SsisSolutionSearchResult FindAllReferences(
        SsisSolutionSearchSnapshot snapshot,
        SsisFindReferencesQuery query,
        bool fromCache = false,
        CancellationToken token = default)
    {
        ArgumentNullException.ThrowIfNull(snapshot);
        ArgumentNullException.ThrowIfNull(query);
        token.ThrowIfCancellationRequested();

        var sw = Stopwatch.StartNew();
        var rawSymbol = query.SymbolName?.Trim() ?? string.Empty;
        if (rawSymbol.Length > SsisSearchLimits.MaxPatternChars)
        {
            throw new SsisCoreException(
                SsisErrorCodes.InvalidFormat,
                $"Symbol name exceeds the maximum length of {SsisSearchLimits.MaxPatternChars} characters.");
        }
        if (rawSymbol.Contains('\0'))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Symbol name contains an invalid NUL character.");
        }

        var kind = string.IsNullOrWhiteSpace(query.SymbolKind) ? SsisSymbolKinds.Auto : query.SymbolKind;
        if (!SsisSymbolKinds.IsValid(kind))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Unsupported symbol kind '{kind}'.");
        }

        if (string.IsNullOrWhiteSpace(rawSymbol))
        {
            return new SsisSolutionSearchResult(
                [],
                0,
                Truncated: false,
                TimedOut: false,
                snapshot.FilesIndexed,
                snapshot.FilesTruncated,
                fromCache,
                snapshot.LockedProjectsSkipped,
                sw.ElapsedMilliseconds,
                NormalizedSymbol: string.Empty,
                SymbolKind: kind);
        }

        var target = ParseReferenceTarget(rawSymbol, kind);
        var maxMatches = Math.Clamp(query.MaxMatches ?? SsisSearchLimits.MaxMatches, 1, SsisSearchLimits.MaxMatches);

        // If searching for a connection by name or GUID (or auto), collect matching connection manager DTSIDs/names.
        var matchingConnectionIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var matchingConnectionNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        string? resolvedDisplayName = null;
        string? resolvedSymbolKind = null;
        if (target.Kind is SsisSymbolKinds.Auto or SsisSymbolKinds.Connection)
        {
            foreach (var entry in snapshot.Entries)
            {
                if (!string.IsNullOrEmpty(query.ProjectKey)
                    && !entry.ProjectKey.Equals(query.ProjectKey, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (entry.DeclarationKind != SsisSymbolKinds.Connection) continue;
                if (MatchesConnectionIdentity(entry, target))
                {
                    if (!string.IsNullOrWhiteSpace(entry.DeclarationId))
                        matchingConnectionIds.Add(NormalizeGuid(entry.DeclarationId));
                    if (!string.IsNullOrWhiteSpace(entry.DeclarationName))
                    {
                        matchingConnectionNames.Add(entry.DeclarationName);
                        resolvedDisplayName ??= entry.DeclarationName;
                        resolvedSymbolKind ??= SsisSymbolKinds.Connection;
                    }
                }
            }
            if (LooksLikeGuid(target.Name))
            {
                matchingConnectionIds.Add(NormalizeGuid(target.Name));
            }
        }

        // If searching for a Control Flow task or Data Flow component by raw DTSID GUID or RefId (e.g. canvas right-click),
        // resolve matching Component declarations by DeclarationId as well as DeclarationName.
        var matchingComponentIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var matchingComponentNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (target.Kind is SsisSymbolKinds.Auto or SsisSymbolKinds.Component)
        {
            foreach (var entry in snapshot.Entries)
            {
                if (!string.IsNullOrEmpty(query.ProjectKey)
                    && !entry.ProjectKey.Equals(query.ProjectKey, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (entry.DeclarationKind != SsisSymbolKinds.Component) continue;
                if (MatchesComponentIdentity(entry, target))
                {
                    if (!string.IsNullOrWhiteSpace(entry.DeclarationId))
                    {
                        matchingComponentIds.Add(entry.DeclarationId);
                        if (LooksLikeGuid(entry.DeclarationId))
                            matchingComponentIds.Add(NormalizeGuid(entry.DeclarationId));
                    }
                    if (!string.IsNullOrWhiteSpace(entry.DeclarationName))
                    {
                        matchingComponentNames.Add(entry.DeclarationName);
                        resolvedDisplayName ??= entry.DeclarationName;
                        resolvedSymbolKind ??= SsisSymbolKinds.Component;
                    }
                }
            }
        }

        var matches = new List<SsisSearchMatch>(Math.Min(maxMatches, 64));
        var truncated = false;
        var seenKeys = new HashSet<string>(StringComparer.Ordinal);

        foreach (var entry in snapshot.Entries)
        {
            token.ThrowIfCancellationRequested();
            if (!string.IsNullOrEmpty(query.ProjectKey)
                && !entry.ProjectKey.Equals(query.ProjectKey, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            // 1. Check declaration match
            if (IsDeclarationMatch(entry, target, matchingConnectionIds, matchingConnectionNames, matchingComponentIds, matchingComponentNames))
            {
                if (matches.Count >= maxMatches)
                {
                    truncated = true;
                    break;
                }
                var highlightNeedle = !string.IsNullOrEmpty(entry.DeclarationName)
                    && entry.SearchableText.Contains(entry.DeclarationName, StringComparison.OrdinalIgnoreCase)
                    ? entry.DeclarationName
                    : target.Name;
                var (idx, len) = FindHighlightSpan(entry.SearchableText, highlightNeedle);
                var match = CreateMatch(entry, idx, len, SsisReferenceKinds.Declaration);
                var dedupKey = MatchDedupKey(match);
                if (seenKeys.Add(dedupKey))
                {
                    matches.Add(match);
                }
            }

            // 2. Check pre-extracted semantic references on the entry
            foreach (var symRef in entry.SymbolRefs)
            {
                token.ThrowIfCancellationRequested();
                if (!IsSymbolRefMatch(symRef, target, matchingConnectionIds, matchingConnectionNames, matchingComponentIds, matchingComponentNames))
                    continue;

                if (matches.Count >= maxMatches)
                {
                    truncated = true;
                    break;
                }

                var offset = symRef.Offset >= 0 && symRef.Offset < entry.SearchableText.Length
                    ? symRef.Offset
                    : FindHighlightSpan(entry.SearchableText, symRef.RawText).Index;
                var length = symRef.Length > 0 && offset + symRef.Length <= entry.SearchableText.Length
                    ? symRef.Length
                    : Math.Min(symRef.RawText.Length, Math.Max(0, entry.SearchableText.Length - offset));

                var match = CreateMatch(entry, offset, length, symRef.ReferenceKind);
                var dedupKey = MatchDedupKey(match);
                if (seenKeys.Add(dedupKey))
                {
                    matches.Add(match);
                }
            }

            if (truncated) break;

            // 3. For SQL table / object searches (or auto fallback on SQL category), also match identifier tokens inside SQL statements
            if (entry.Category == SsisSearchCategories.Sql
                && target.Kind is SsisSymbolKinds.Table or SsisSymbolKinds.Auto
                && !string.IsNullOrEmpty(target.BareName)
                && entry.SymbolRefs.All(r => !IsSymbolRefMatch(r, target, matchingConnectionIds, matchingConnectionNames, matchingComponentIds, matchingComponentNames)))
            {
                var sqlIdx = FindWholeIdentifier(entry.SearchableText, target.BareName);
                if (sqlIdx >= 0)
                {
                    if (matches.Count >= maxMatches)
                    {
                        truncated = true;
                        break;
                    }
                    var match = CreateMatch(entry, sqlIdx, target.BareName.Length, SsisReferenceKinds.Sql);
                    var dedupKey = MatchDedupKey(match);
                    if (seenKeys.Add(dedupKey))
                    {
                        matches.Add(match);
                    }
                }
            }
        }

        // Order declarations first, then by project, package, location, line.
        matches.Sort(static (a, b) =>
        {
            var declA = a.ReferenceKind == SsisReferenceKinds.Declaration ? 0 : 1;
            var declB = b.ReferenceKind == SsisReferenceKinds.Declaration ? 0 : 1;
            var c = declA.CompareTo(declB);
            if (c != 0) return c;
            c = StringComparer.OrdinalIgnoreCase.Compare(a.ProjectName, b.ProjectName);
            if (c != 0) return c;
            c = StringComparer.OrdinalIgnoreCase.Compare(a.PackageName ?? string.Empty, b.PackageName ?? string.Empty);
            if (c != 0) return c;
            c = StringComparer.OrdinalIgnoreCase.Compare(a.LocationLabel, b.LocationLabel);
            if (c != 0) return c;
            return a.Line.CompareTo(b.Line);
        });

        sw.Stop();
        return new SsisSolutionSearchResult(
            matches,
            matches.Count,
            truncated,
            TimedOut: false,
            snapshot.FilesIndexed,
            snapshot.FilesTruncated,
            fromCache,
            snapshot.LockedProjectsSkipped,
            sw.ElapsedMilliseconds,
            NormalizedSymbol: resolvedDisplayName ?? target.NormalizedDisplay,
            SymbolKind: resolvedSymbolKind ?? target.Kind);
    }

    private sealed record ReferenceTarget(
        string Kind,
        string Namespace,
        string Name,
        string BareName,
        string NormalizedDisplay);

    private static ReferenceTarget ParseReferenceTarget(string raw, string requestedKind)
    {
        var text = raw.Trim();
        var inferredKind = requestedKind;

        // Strip @[...] or @... wrapper
        if (text.StartsWith("@[", StringComparison.Ordinal) && text.EndsWith(']') && text.Length > 3)
        {
            text = text[2..^1].Trim();
        }
        else if (text.StartsWith('@') && text.Length > 1 && !text.Contains(' '))
        {
            text = text[1..].Trim();
        }

        // Strip Project.ConnectionManagers[...] or Package.ConnectionManagers[...]
        var connMgrMarker = ".ConnectionManagers[";
        var cmIdx = text.IndexOf(connMgrMarker, StringComparison.OrdinalIgnoreCase);
        if (cmIdx >= 0 && text.EndsWith(']'))
        {
            var inner = text[(cmIdx + connMgrMarker.Length)..^1].Trim();
            if (inferredKind == SsisSymbolKinds.Auto) inferredKind = SsisSymbolKinds.Connection;
            return new ReferenceTarget(inferredKind, string.Empty, inner, inner, inner);
        }

        // Handle Namespace::Name (e.g. User::BatchId, $Project::ServerName, $Package::RunDate, System::PackageName)
        var sep = text.IndexOf("::", StringComparison.Ordinal);
        if (sep >= 0)
        {
            var ns = text[..sep].Trim();
            var name = text[(sep + 2)..].Trim();
            if (inferredKind == SsisSymbolKinds.Auto)
            {
                inferredKind = ns.Equals("$Project", StringComparison.OrdinalIgnoreCase)
                    || ns.Equals("$Package", StringComparison.OrdinalIgnoreCase)
                    ? SsisSymbolKinds.Parameter
                    : SsisSymbolKinds.Variable;
            }
            return new ReferenceTarget(inferredKind, ns, name, name, $"{ns}::{name}");
        }

        // Handle bracketed SQL table names like [dbo].[Orders] or dbo.Orders
        var unbracketed = text.Replace("[", string.Empty, StringComparison.Ordinal)
            .Replace("]", string.Empty, StringComparison.Ordinal)
            .Replace("\"", string.Empty, StringComparison.Ordinal)
            .Trim();
        var dot = unbracketed.LastIndexOf('.');
        var bare = dot >= 0 && dot + 1 < unbracketed.Length ? unbracketed[(dot + 1)..] : unbracketed;
        if (dot >= 0 && inferredKind == SsisSymbolKinds.Auto)
        {
            inferredKind = SsisSymbolKinds.Table;
        }

        return new ReferenceTarget(inferredKind, string.Empty, unbracketed, bare, unbracketed);
    }

    private static bool MatchesConnectionIdentity(SsisIndexedEntry entry, ReferenceTarget target)
    {
        if (!string.IsNullOrEmpty(entry.DeclarationName)
            && entry.DeclarationName.Equals(target.Name, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        if (!string.IsNullOrEmpty(entry.DeclarationId)
            && NormalizeGuid(entry.DeclarationId).Equals(NormalizeGuid(target.Name), StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return false;
    }

    private static bool MatchesComponentIdentity(SsisIndexedEntry entry, ReferenceTarget target)
    {
        if (!string.IsNullOrEmpty(entry.DeclarationName)
            && entry.DeclarationName.Equals(target.Name, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        if (!string.IsNullOrEmpty(entry.DeclarationId))
        {
            if (entry.DeclarationId.Equals(target.Name, StringComparison.OrdinalIgnoreCase))
                return true;
            if (LooksLikeGuid(entry.DeclarationId) && LooksLikeGuid(target.Name)
                && NormalizeGuid(entry.DeclarationId).Equals(NormalizeGuid(target.Name), StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsDeclarationMatch(
        SsisIndexedEntry entry,
        ReferenceTarget target,
        HashSet<string> connIds,
        HashSet<string> connNames,
        HashSet<string> compIds,
        HashSet<string> compNames)
    {
        if (string.IsNullOrEmpty(entry.DeclarationKind)) return false;

        if (target.Kind != SsisSymbolKinds.Auto)
        {
            var compatible = (target.Kind, entry.DeclarationKind) switch
            {
                (SsisSymbolKinds.Variable, SsisSymbolKinds.Variable) => true,
                (SsisSymbolKinds.Parameter, SsisSymbolKinds.Parameter) => true,
                (SsisSymbolKinds.Connection, SsisSymbolKinds.Connection) => true,
                (SsisSymbolKinds.Component, SsisSymbolKinds.Component) => true,
                _ => false,
            };
            if (!compatible) return false;
        }

        if (entry.DeclarationKind == SsisSymbolKinds.Connection)
        {
            return MatchesConnectionIdentity(entry, target)
                || (!string.IsNullOrEmpty(entry.DeclarationId) && connIds.Contains(NormalizeGuid(entry.DeclarationId)))
                || (!string.IsNullOrEmpty(entry.DeclarationName) && connNames.Contains(entry.DeclarationName));
        }

        if (entry.DeclarationKind == SsisSymbolKinds.Component)
        {
            return MatchesComponentIdentity(entry, target)
                || (!string.IsNullOrEmpty(entry.DeclarationId) && (compIds.Contains(entry.DeclarationId) || (LooksLikeGuid(entry.DeclarationId) && compIds.Contains(NormalizeGuid(entry.DeclarationId)))))
                || (!string.IsNullOrEmpty(entry.DeclarationName) && compNames.Contains(entry.DeclarationName));
        }

        if (string.IsNullOrEmpty(entry.DeclarationName)) return false;
        if (!entry.DeclarationName.Equals(target.Name, StringComparison.OrdinalIgnoreCase)) return false;
        if (!string.IsNullOrEmpty(target.Namespace) && !string.IsNullOrEmpty(entry.DeclarationNamespace))
        {
            return entry.DeclarationNamespace.Equals(target.Namespace, StringComparison.OrdinalIgnoreCase);
        }
        return true;
    }

    private static bool IsSymbolRefMatch(
        SsisSemanticSymbolRef symRef,
        ReferenceTarget target,
        HashSet<string> connIds,
        HashSet<string> connNames,
        HashSet<string> compIds,
        HashSet<string> compNames)
    {
        if (symRef.Kind == SsisSymbolKinds.Connection)
        {
            if (target.Kind is not (SsisSymbolKinds.Auto or SsisSymbolKinds.Connection)) return false;
            var normRef = NormalizeGuid(symRef.Name);
            return symRef.Name.Equals(target.Name, StringComparison.OrdinalIgnoreCase)
                || normRef.Equals(NormalizeGuid(target.Name), StringComparison.OrdinalIgnoreCase)
                || connIds.Contains(normRef)
                || connNames.Contains(symRef.Name);
        }

        if (symRef.Kind == SsisSymbolKinds.Table)
        {
            if (target.Kind is not (SsisSymbolKinds.Auto or SsisSymbolKinds.Table)) return false;
            var refUnbracketed = symRef.Name.Replace("[", string.Empty, StringComparison.Ordinal)
                .Replace("]", string.Empty, StringComparison.Ordinal)
                .Replace("\"", string.Empty, StringComparison.Ordinal)
                .Trim();
            var refDot = refUnbracketed.LastIndexOf('.');
            var refBare = refDot >= 0 && refDot + 1 < refUnbracketed.Length ? refUnbracketed[(refDot + 1)..] : refUnbracketed;
            return refUnbracketed.Equals(target.Name, StringComparison.OrdinalIgnoreCase)
                || (target.Name.IndexOf('.') < 0 && refBare.Equals(target.BareName, StringComparison.OrdinalIgnoreCase))
                || (refUnbracketed.IndexOf('.') < 0 && refBare.Equals(target.BareName, StringComparison.OrdinalIgnoreCase));
        }

        if (symRef.Kind is SsisSymbolKinds.Variable or SsisSymbolKinds.Parameter)
        {
            if (target.Kind is not (SsisSymbolKinds.Auto or SsisSymbolKinds.Variable or SsisSymbolKinds.Parameter))
                return false;
            if (!symRef.Name.Equals(target.Name, StringComparison.OrdinalIgnoreCase)) return false;
            if (!string.IsNullOrEmpty(target.Namespace) && !string.IsNullOrEmpty(symRef.Namespace))
            {
                return symRef.Namespace.Equals(target.Namespace, StringComparison.OrdinalIgnoreCase);
            }
            if (target.Kind == SsisSymbolKinds.Parameter
                && !string.IsNullOrEmpty(symRef.Namespace)
                && !symRef.Namespace.StartsWith('$'))
            {
                return false;
            }
            return true;
        }

        if (symRef.Kind == SsisSymbolKinds.Component)
        {
            if (target.Kind is not (SsisSymbolKinds.Auto or SsisSymbolKinds.Component)) return false;
            return symRef.Name.Equals(target.Name, StringComparison.OrdinalIgnoreCase)
                || compIds.Contains(symRef.Name)
                || (LooksLikeGuid(symRef.Name) && compIds.Contains(NormalizeGuid(symRef.Name)))
                || compNames.Contains(symRef.Name);
        }

        return false;
    }

    private static string MatchDedupKey(SsisSearchMatch m) =>
        $"{m.ProjectKey}\0{m.PackageRelativePath}\0{m.Surface}\0{m.NodeId}\0{m.ScriptRelativePath}\0{m.Line}\0{m.Column}\0{m.ReferenceKind}\0{m.LocationLabel}";

    private static (int Index, int Length) FindHighlightSpan(string text, string needle)
    {
        if (string.IsNullOrEmpty(text) || string.IsNullOrEmpty(needle))
            return (0, Math.Min(text.Length, 1));
        var idx = text.IndexOf(needle, StringComparison.OrdinalIgnoreCase);
        if (idx >= 0) return (idx, needle.Length);
        return (0, Math.Min(text.Length, needle.Length));
    }

    private static int FindWholeIdentifier(string text, string identifier)
    {
        if (string.IsNullOrEmpty(text) || string.IsNullOrEmpty(identifier)) return -1;
        var pos = 0;
        while (pos < text.Length)
        {
            var idx = text.IndexOf(identifier, pos, StringComparison.OrdinalIgnoreCase);
            if (idx < 0) return -1;
            var leftOk = idx == 0 || !IsIdentifierChar(text[idx - 1]);
            var rightPos = idx + identifier.Length;
            var rightOk = rightPos >= text.Length || !IsIdentifierChar(text[rightPos]);
            if (leftOk && rightOk) return idx;
            pos = idx + 1;
        }
        return -1;
    }

    private static bool IsIdentifierChar(char ch) => char.IsLetterOrDigit(ch) || ch == '_';

    private static SsisSearchMatch CreateMatch(SsisIndexedEntry entry, int matchIndex, int matchLength, string? referenceKind)
    {
        var text = entry.SearchableText;
        var safeIndex = Math.Clamp(matchIndex, 0, Math.Max(0, text.Length));
        var safeLength = Math.Clamp(matchLength, 0, Math.Max(0, text.Length - safeIndex));
        var (line, column, lineStart, lineEnd) = ComputeLineAndColumn(text, safeIndex);
        var (snippet, snippetMatchStart, snippetMatchLength) = BuildBoundedSnippet(
            text,
            lineStart,
            lineEnd,
            safeIndex,
            safeLength,
            SsisSearchLimits.MaxSnippetChars);

        return new SsisSearchMatch(
            entry.Category,
            entry.ProjectKey,
            entry.ProjectName,
            entry.PackageRelativePath,
            entry.PackageName,
            entry.Surface,
            entry.NodeId,
            entry.ParentTaskId,
            entry.ScriptRelativePath,
            line,
            column,
            entry.SymbolName,
            entry.LocationLabel,
            snippet,
            snippetMatchStart,
            snippetMatchLength,
            referenceKind);
    }

    private static (int Line, int Column, int LineStart, int LineEnd) ComputeLineAndColumn(string text, int index)
    {
        var line = 1;
        var lineStart = 0;
        for (var i = 0; i < index && i < text.Length; i++)
        {
            if (text[i] == '\n')
            {
                line++;
                lineStart = i + 1;
            }
        }

        var lineEnd = text.IndexOf('\n', Math.Min(index, text.Length));
        if (lineEnd < 0) lineEnd = text.Length;
        if (lineEnd > lineStart && text[lineEnd - 1] == '\r') lineEnd--;

        var column = (index - lineStart) + 1;
        return (line, Math.Max(1, column), lineStart, lineEnd);
    }

    private static (string Snippet, int MatchStart, int MatchLength) BuildBoundedSnippet(
        string text,
        int lineStart,
        int lineEnd,
        int matchIndex,
        int matchLength,
        int maxChars)
    {
        if (lineEnd <= lineStart)
            return (string.Empty, 0, 0);

        // Trim leading indentation while tracking shift for accurate highlight offsets.
        var trimStart = lineStart;
        while (trimStart < lineEnd && (text[trimStart] == ' ' || text[trimStart] == '\t'))
            trimStart++;
        var trimEnd = lineEnd;
        while (trimEnd > trimStart && (text[trimEnd - 1] == ' ' || text[trimEnd - 1] == '\t'))
            trimEnd--;

        if (trimStart > matchIndex) trimStart = lineStart;
        var relMatchStart = Math.Max(0, matchIndex - trimStart);
        var relMatchEnd = Math.Min(trimEnd - trimStart, relMatchStart + matchLength);
        var lineLen = trimEnd - trimStart;

        if (lineLen <= maxChars)
        {
            var raw = text.Substring(trimStart, lineLen).Replace('\r', ' ').Replace('\n', ' ');
            var mLen = Math.Max(0, Math.Min(relMatchEnd - relMatchStart, raw.Length - relMatchStart));
            return (raw, Math.Min(relMatchStart, raw.Length), mLen);
        }

        // Window around the match so it stays centered within maxChars (accounting for ellipsis).
        var budget = Math.Max(16, maxChars - 6);
        var half = budget / 2;
        var winStart = Math.Max(0, relMatchStart - half);
        var winEnd = Math.Min(lineLen, winStart + budget);
        if (winEnd - winStart < budget)
        {
            winStart = Math.Max(0, winEnd - budget);
        }

        var prefix = winStart > 0 ? "..." : string.Empty;
        var suffix = winEnd < lineLen ? "..." : string.Empty;
        var body = text.Substring(trimStart + winStart, winEnd - winStart).Replace('\r', ' ').Replace('\n', ' ');
        var snippet = prefix + body + suffix;
        if (snippet.Length > maxChars)
        {
            snippet = snippet[..maxChars];
        }

        var adjustedStart = Math.Clamp(prefix.Length + (relMatchStart - winStart), 0, snippet.Length);
        var adjustedLen = Math.Clamp(relMatchEnd - relMatchStart, 0, Math.Max(0, snippet.Length - adjustedStart));
        return (snippet, adjustedStart, adjustedLen);
    }

    private static bool IsWholeWordMatch(string text, int index, int length)
    {
        if (length <= 0 || index < 0 || index + length > text.Length)
        {
            return false;
        }

        static bool IsWordChar(char ch) =>
            (ch >= 'A' && ch <= 'Z')
            || (ch >= 'a' && ch <= 'z')
            || (ch >= '0' && ch <= '9')
            || ch == '_';

        var first = text[index];
        var last = text[index + length - 1];
        if (index > 0 && IsWordChar(first) && IsWordChar(text[index - 1]))
        {
            return false;
        }
        var end = index + length;
        if (end < text.Length && IsWordChar(last) && IsWordChar(text[end]))
        {
            return false;
        }
        return true;
    }

    private static bool IsSecretKeyName(string? name) =>
        ConnectionStringSanitizer.IsSensitivePropertyName(name);

    private static string NormalizeGuid(string value) =>
        value.Trim().Trim('{', '}').ToUpperInvariant();

    private static bool LooksLikeGuid(string value) =>
        Guid.TryParse(value.Trim().Trim('{', '}'), out _);

    private sealed class SnapshotBuilder(ISsisPasswordCrypto crypto, int maxEntries, CancellationToken token)
    {
        private readonly List<SsisIndexedEntry> entries = [];
        private readonly List<string> lockedProjects = [];
        private readonly HashSet<string> lockedProjectSet = new(StringComparer.OrdinalIgnoreCase);
        private int filesIndexed;
        private bool filesTruncated;

        public SsisSolutionSearchSnapshot Build(string cacheKey) => new(
            cacheKey,
            entries,
            lockedProjects,
            filesIndexed,
            filesTruncated,
            DateTimeOffset.UtcNow);

        private bool TryConsumeFileBudget()
        {
            if (filesIndexed >= SsisSearchLimits.MaxFiles)
            {
                filesTruncated = true;
                return false;
            }
            filesIndexed++;
            return true;
        }

        private void AddEntry(SsisIndexedEntry entry)
        {
            if (entries.Count >= maxEntries)
            {
                filesTruncated = true;
                return;
            }
            entries.Add(entry);
        }

        private void MarkProjectLocked(string projectName)
        {
            if (lockedProjectSet.Add(projectName))
            {
                lockedProjects.Add(projectName);
            }
        }

        public void IndexProject(SsisSearchProjectSource source)
        {
            if (source.Unloaded) return;
            if (source.Locked)
            {
                MarkProjectLocked(source.ProjectName);
                return;
            }

            string canonicalRoot;
            string resolvedDtproj;
            try
            {
                canonicalRoot = SsisPathGuard.CanonicalizeRoot(source.RootPath);
                resolvedDtproj = SsisPathGuard.ResolveContainedPath(canonicalRoot, source.ProjectPath);
            }
            catch
            {
                return;
            }

            if (!File.Exists(resolvedDtproj) || !TryConsumeFileBudget()) return;

            SsisProject project;
            string canonicalProjectDir;
            try
            {
                var dtprojDoc = SsisXml.LoadFile(canonicalRoot, resolvedDtproj);
                var fallbackName = string.IsNullOrWhiteSpace(source.ProjectName)
                    ? Path.GetFileNameWithoutExtension(resolvedDtproj)
                    : source.ProjectName;

                if (HasEncryptedXml(dtprojDoc))
                {
                    if (string.IsNullOrEmpty(source.Password) || crypto is not SsisPasswordCryptoProvider provider)
                    {
                        MarkProjectLocked(fallbackName);
                        return;
                    }
                    var dtprojXml = provider.DecryptDtprojXml(SsisXml.WriteCanonical(dtprojDoc), source.Password.AsSpan());
                    project = SsisProjectSerializer.Parse(dtprojXml, fallbackName);
                }
                else
                {
                    project = SsisProjectSerializer.ParseDocument(dtprojDoc, fallbackName);
                }
                var projectDir = Path.GetDirectoryName(resolvedDtproj);
                if (string.IsNullOrEmpty(projectDir)) return;
                canonicalProjectDir = SsisPathGuard.CanonicalizeRoot(projectDir);
            }
            catch
            {
                return;
            }

            var projectName = string.IsNullOrWhiteSpace(project.Name) ? source.ProjectName : project.Name;
            var requiresPassword = project.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithPassword
                or SsisProtectionLevel.EncryptAllWithPassword;
            if (requiresPassword && string.IsNullOrEmpty(source.Password))
            {
                MarkProjectLocked(projectName);
                return;
            }

            // 1. Project.params
            IndexProjectParams(canonicalProjectDir, source.ProjectKey, projectName, source.Password);

            // 2. Project Connection Managers (.conmgr)
            foreach (var connEntry in project.ConnectionManagers)
            {
                token.ThrowIfCancellationRequested();
                try
                {
                    IndexProjectConnectionManager(canonicalProjectDir, source.ProjectKey, projectName, connEntry.RelativePath, source.Password);
                }
                catch (SsisCoreException)
                {
                    // Skip malformed or path-violating .conmgr entries without aborting the rest of solution search.
                }
            }

            // 3. Project Packages (.dtsx)
            foreach (var pkgEntry in project.Packages)
            {
                token.ThrowIfCancellationRequested();
                try
                {
                    var rel = SsisPathGuard.NormalizeRelativeSsisPath(pkgEntry.RelativePath);
                    if (!SsisPathGuard.TryResolveContainedPath(canonicalProjectDir, rel, out var resolvedPkg, out _))
                        continue;
                    if (!File.Exists(resolvedPkg)) continue;
                    IndexPackageFile(canonicalProjectDir, resolvedPkg, rel, source.ProjectKey, projectName, source.Password);
                }
                catch (SsisCoreException)
                {
                    // Skip malformed or path-violating .dtsx entries without aborting the rest of solution search.
                }
            }

            // 4. Externalized .cs scripts
            IndexExternalScripts(canonicalProjectDir, source.ProjectKey, projectName);
        }

        public void IndexStandalone(SsisSearchStandaloneSource source)
        {
            if (source.Locked)
            {
                MarkProjectLocked(source.PackageName);
                return;
            }

            string canonicalRoot;
            string resolvedPkg;
            try
            {
                canonicalRoot = SsisPathGuard.CanonicalizeRoot(source.RootPath);
                resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, source.PackagePath);
            }
            catch
            {
                return;
            }

            if (!File.Exists(resolvedPkg)) return;
            var rel = Path.GetRelativePath(canonicalRoot, resolvedPkg).Replace('\\', '/');
            IndexPackageFile(canonicalRoot, resolvedPkg, rel, "standalone", source.PackageName, source.Password);
        }

        private void IndexProjectParams(string canonicalProjectDir, string projectKey, string projectName, string? password)
        {
            if (!SsisPathGuard.TryResolveContainedPath(canonicalProjectDir, "Project.params", out var paramsPath, out _)
                || !File.Exists(paramsPath))
                return;
            if (!TryConsumeFileBudget()) return;

            try
            {
                var doc = SsisXml.LoadFile(canonicalProjectDir, paramsPath);
                var rootEncrypted = doc.Root is not null && HasEncryptionMarker(doc.Root);
                ProjectParamsDocument parsed;

                if (HasEncryptedXml(doc))
                {
                    if (!string.IsNullOrEmpty(password) && crypto is SsisPasswordCryptoProvider provider)
                    {
                        var xml = provider.DecryptProjectParamsXml(SsisXml.WriteCanonical(doc), password.AsSpan());
                        parsed = ProjectParamsSerializer.Parse(xml);
                    }
                    else if (rootEncrypted)
                    {
                        MarkProjectLocked(projectName);
                        return;
                    }
                    else
                    {
                        parsed = ProjectParamsSerializer.ParseDocument(doc);
                    }
                }
                else
                {
                    parsed = ProjectParamsSerializer.ParseDocument(doc);
                }
                parsed.StripSensitive();
                foreach (var param in parsed.Parameters)
                {
                    token.ThrowIfCancellationRequested();
                    var isSensitive = param.Sensitive
                        || param.RawEncryptedValueElement is not null
                        || !string.IsNullOrEmpty(param.Salt)
                        || !string.IsNullOrEmpty(param.Iv);

                    // NEVER index or expose plaintext values from Sensitive="1" parameters!
                    var safeValue = isSensitive
                        ? "[Sensitive]"
                        : SanitizeIfConnectionStringLike(param.Value ?? string.Empty);

                    var text = string.IsNullOrWhiteSpace(param.Description)
                        ? $"$Project::{param.Name} = {safeValue}"
                        : $"$Project::{param.Name} = {safeValue} // {param.Description}";

                    AddEntry(new SsisIndexedEntry(
                        Category: SsisSearchCategories.Variables,
                        ProjectKey: projectKey,
                        ProjectName: projectName,
                        PackageRelativePath: null,
                        PackageName: null,
                        Surface: SsisSearchSurfaces.ProjectParams,
                        NodeId: param.Name,
                        ParentTaskId: null,
                        ScriptRelativePath: null,
                        SymbolName: $"$Project::{param.Name}",
                        LocationLabel: "Project.params",
                        SearchableText: text,
                        DeclarationKind: SsisSymbolKinds.Parameter,
                        DeclarationNamespace: "$Project",
                        DeclarationName: param.Name,
                        DeclarationId: param.Id,
                        SymbolRefs: []));
                }
            }
            catch
            {
                // Skip unreadable Project.params without aborting solution search.
            }
        }

        private void IndexProjectConnectionManager(
            string canonicalProjectDir,
            string projectKey,
            string projectName,
            string relativePath,
            string? password)
        {
            var rel = SsisPathGuard.NormalizeRelativeSsisPath(relativePath);
            if (!SsisPathGuard.TryResolveContainedPath(canonicalProjectDir, rel, out var resolvedConn, out _)
                || !File.Exists(resolvedConn))
                return;
            if (!TryConsumeFileBudget()) return;

            try
            {
                var doc = SsisXml.LoadFile(canonicalProjectDir, resolvedConn);
                ConnectionManagerDocument conn;
                if (HasEncryptedXml(doc))
                {
                    if (!string.IsNullOrEmpty(password) && crypto is SsisPasswordCryptoProvider provider)
                    {
                        var xml = provider.DecryptConnectionManagerXml(SsisXml.WriteCanonical(doc), password.AsSpan());
                        conn = ConnectionManagerSerializer.Parse(xml);
                    }
                    else if (doc.Root is not null && HasEncryptionMarker(doc.Root))
                    {
                        MarkProjectLocked(projectName);
                        return;
                    }
                    else
                    {
                        conn = ConnectionManagerSerializer.ParseElement(doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .conmgr XML document."));
                    }
                }
                else
                {
                    conn = ConnectionManagerSerializer.ParseElement(doc.Root ?? throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "Empty .conmgr XML document."));
                }
                conn.StripSensitive();
                IndexConnectionManager(conn, projectKey, projectName, packageRel: null, packageName: null, scopeLabel: "Project Connection");
            }
            catch
            {
                // Skip unreadable .conmgr safely.
            }
        }

        private void IndexConnectionManager(
            ConnectionManagerDocument conn,
            string projectKey,
            string projectName,
            string? packageRel,
            string? packageName,
            string scopeLabel)
        {
            var nodeId = !string.IsNullOrWhiteSpace(conn.DtsId) ? conn.DtsId : conn.ObjectName;
            var sanitizedCs = SanitizeConnectionStringForSearch(conn.ConnectionString);
            var sb = new StringBuilder();
            sb.Append(conn.ObjectName);
            if (!string.IsNullOrWhiteSpace(conn.CreationName)) sb.Append(" (").Append(conn.CreationName).Append(')');
            if (!string.IsNullOrWhiteSpace(sanitizedCs)) sb.Append(" — ").Append(sanitizedCs);
            if (!string.IsNullOrWhiteSpace(conn.Description)) sb.Append(" // ").Append(conn.Description);

            AddEntry(new SsisIndexedEntry(
                Category: SsisSearchCategories.Connections,
                ProjectKey: projectKey,
                ProjectName: projectName,
                PackageRelativePath: packageRel,
                PackageName: packageName,
                Surface: SsisSearchSurfaces.Connections,
                NodeId: nodeId,
                ParentTaskId: null,
                ScriptRelativePath: null,
                SymbolName: conn.ObjectName,
                LocationLabel: $"{scopeLabel} ({conn.CreationName})",
                SearchableText: sb.ToString(),
                DeclarationKind: SsisSymbolKinds.Connection,
                DeclarationNamespace: packageRel is null ? "Project" : "Package",
                DeclarationName: conn.ObjectName,
                DeclarationId: conn.DtsId,
                SymbolRefs: []));

            foreach (var expr in conn.PropertyExpressions)
            {
                if (IsSecretKeyName(expr.Name)) continue;
                IndexExpressionEntry(
                    expr.Expression,
                    projectKey,
                    projectName,
                    packageRel,
                    packageName,
                    SsisSearchSurfaces.Connections,
                    nodeId,
                    parentTaskId: null,
                    symbolName: conn.ObjectName,
                    locationLabel: $"{scopeLabel} › {conn.ObjectName} › PropertyExpression[{expr.Name}]");
            }
        }

        private void IndexPackageFile(
            string canonicalRoot,
            string resolvedPkg,
            string packageRel,
            string projectKey,
            string projectName,
            string? password)
        {
            if (!TryConsumeFileBudget()) return;

            DtsxPackage pkg;
            try
            {
                var doc = SsisXml.LoadFile(canonicalRoot, resolvedPkg);
                var rootEncrypted = doc.Root is not null && HasEncryptionMarker(doc.Root);
                if (HasEncryptedXml(doc))
                {
                    if (!string.IsNullOrEmpty(password))
                    {
                        var xml = crypto.DecryptPackageXml(SsisXml.WriteCanonical(doc), password.AsSpan());
                        pkg = DtsxSerializer.Parse(xml);
                    }
                    else if (rootEncrypted)
                    {
                        MarkProjectLocked(projectName);
                        return;
                    }
                    else
                    {
                        pkg = DtsxSerializer.ParseDocument(doc);
                    }
                }
                else
                {
                    pkg = DtsxSerializer.ParseDocument(doc);
                }
                pkg.StripSensitive();
            }
            catch
            {
                return;
            }

            var pkgName = string.IsNullOrWhiteSpace(pkg.ObjectName)
                ? Path.GetFileNameWithoutExtension(resolvedPkg)
                : pkg.ObjectName;

            // Package PropertyExpressions
            foreach (var expr in pkg.PropertyExpressions)
            {
                if (IsSecretKeyName(expr.Name)) continue;
                IndexExpressionEntry(
                    expr.Expression,
                    projectKey,
                    projectName,
                    packageRel,
                    pkgName,
                    SsisSearchSurfaces.ControlFlow,
                    pkg.DtsId,
                    parentTaskId: null,
                    symbolName: pkgName,
                    locationLabel: $"{pkgName} › PropertyExpression[{expr.Name}]");
            }

            // Package Parameters
            foreach (var param in pkg.PackageParameters)
            {
                var isSensitive = param.Sensitive
                    || param.RawEncryptedElement is not null
                    || !string.IsNullOrEmpty(param.Salt)
                    || !string.IsNullOrEmpty(param.Iv);

                var safeVal = isSensitive
                    ? "[Sensitive]"
                    : SanitizeIfConnectionStringLike(param.Value ?? string.Empty);

                var text = string.IsNullOrWhiteSpace(param.Description)
                    ? $"$Package::{param.ObjectName} = {safeVal}"
                    : $"$Package::{param.ObjectName} = {safeVal} // {param.Description}";

                AddEntry(new SsisIndexedEntry(
                    Category: SsisSearchCategories.Variables,
                    ProjectKey: projectKey,
                    ProjectName: projectName,
                    PackageRelativePath: packageRel,
                    PackageName: pkgName,
                    Surface: SsisSearchSurfaces.Variables,
                    NodeId: !string.IsNullOrWhiteSpace(param.DtsId) ? param.DtsId : param.ObjectName,
                    ParentTaskId: null,
                    ScriptRelativePath: null,
                    SymbolName: $"$Package::{param.ObjectName}",
                    LocationLabel: $"{pkgName} › Package Parameter",
                    SearchableText: text,
                    DeclarationKind: SsisSymbolKinds.Parameter,
                    DeclarationNamespace: "$Package",
                    DeclarationName: param.ObjectName,
                    DeclarationId: param.DtsId,
                    SymbolRefs: []));
            }

            // Package Connection Managers
            foreach (var conn in pkg.ConnectionManagers)
            {
                IndexConnectionManager(conn, projectKey, projectName, packageRel, pkgName, $"{pkgName} › Connection");
            }

            // Package Variables
            IndexVariables(pkg.Variables, projectKey, projectName, packageRel, pkgName, pkgName);

            // Package Precedence Constraints
            IndexPrecedenceConstraints(pkg.PrecedenceConstraints, projectKey, projectName, packageRel, pkgName, SsisSearchSurfaces.ControlFlow, pkgName);

            // Package Executables
            foreach (var exec in pkg.Executables)
            {
                token.ThrowIfCancellationRequested();
                IndexExecutable(exec, projectKey, projectName, packageRel, pkgName, SsisSearchSurfaces.ControlFlow, pkgName);
            }

            // Package Event Handlers
            foreach (var eh in pkg.EventHandlers)
            {
                token.ThrowIfCancellationRequested();
                IndexEventHandler(eh, projectKey, projectName, packageRel, pkgName, pkgName);
            }
        }

        private void IndexVariables(
            IReadOnlyList<DtsxVariable> variables,
            string projectKey,
            string projectName,
            string packageRel,
            string pkgName,
            string scopeLabel)
        {
            foreach (var v in variables)
            {
                var ns = string.IsNullOrWhiteSpace(v.Namespace) ? "User" : v.Namespace;
                var fullName = $"{ns}::{v.ObjectName}";
                var isSensitive = v.Sensitive
                    || v.RawEncryptedElement is not null
                    || !string.IsNullOrEmpty(v.Salt)
                    || !string.IsNullOrEmpty(v.Iv);

                // NEVER index plaintext value of a Sensitive="1" variable!
                var safeVal = isSensitive
                    ? "[Sensitive]"
                    : SanitizeIfConnectionStringLike(v.Value ?? string.Empty);

                var nodeId = !string.IsNullOrWhiteSpace(v.DtsId) ? v.DtsId : fullName;
                var text = $"{fullName} = {safeVal}";

                AddEntry(new SsisIndexedEntry(
                    Category: SsisSearchCategories.Variables,
                    ProjectKey: projectKey,
                    ProjectName: projectName,
                    PackageRelativePath: packageRel,
                    PackageName: pkgName,
                    Surface: SsisSearchSurfaces.Variables,
                    NodeId: nodeId,
                    ParentTaskId: null,
                    ScriptRelativePath: null,
                    SymbolName: fullName,
                    LocationLabel: $"{scopeLabel} › Variable",
                    SearchableText: text,
                    DeclarationKind: SsisSymbolKinds.Variable,
                    DeclarationNamespace: ns,
                    DeclarationName: v.ObjectName,
                    DeclarationId: v.DtsId,
                    SymbolRefs: []));

                // Never index plaintext literals from Sensitive="1" variable expressions.
                if (!isSensitive && !string.IsNullOrWhiteSpace(v.Expression))
                {
                    IndexExpressionEntry(
                        v.Expression,
                        projectKey,
                        projectName,
                        packageRel,
                        pkgName,
                        SsisSearchSurfaces.Variables,
                        nodeId,
                        parentTaskId: null,
                        symbolName: fullName,
                        locationLabel: $"{scopeLabel} › Variable Expression ({fullName})");
                }
            }
        }

        private void IndexPrecedenceConstraints(
            IReadOnlyList<DtsxPrecedenceConstraint> constraints,
            string projectKey,
            string projectName,
            string packageRel,
            string pkgName,
            string surface,
            string scopeLabel)
        {
            foreach (var pc in constraints)
            {
                if (string.IsNullOrWhiteSpace(pc.Expression)) continue;
                var nodeId = !string.IsNullOrWhiteSpace(pc.DtsId) ? pc.DtsId : pc.RefId;
                var label = string.IsNullOrWhiteSpace(pc.ObjectName) ? "Precedence Constraint" : pc.ObjectName;
                IndexExpressionEntry(
                    pc.Expression,
                    projectKey,
                    projectName,
                    packageRel,
                    pkgName,
                    surface,
                    nodeId,
                    parentTaskId: null,
                    symbolName: label,
                    locationLabel: $"{scopeLabel} › Constraint ({label})");
            }
        }

        private void IndexEventHandler(
            DtsxEventHandler eh,
            string projectKey,
            string projectName,
            string packageRel,
            string pkgName,
            string parentScope)
        {
            var ehScope = $"{parentScope} › {eh.EventName}";
            var ehId = !string.IsNullOrWhiteSpace(eh.DtsId) ? eh.DtsId : eh.RefId;

            IndexVariables(eh.Variables, projectKey, projectName, packageRel, pkgName, ehScope);

            foreach (var expr in eh.PropertyExpressions)
            {
                if (IsSecretKeyName(expr.Name)) continue;
                IndexExpressionEntry(
                    expr.Expression,
                    projectKey,
                    projectName,
                    packageRel,
                    pkgName,
                    SsisSearchSurfaces.EventHandlers,
                    ehId,
                    parentTaskId: null,
                    symbolName: eh.EventName,
                    locationLabel: $"{ehScope} › PropertyExpression[{expr.Name}]");
            }

            IndexPrecedenceConstraints(eh.PrecedenceConstraints, projectKey, projectName, packageRel, pkgName, SsisSearchSurfaces.EventHandlers, ehScope);

            foreach (var child in eh.Executables)
            {
                token.ThrowIfCancellationRequested();
                IndexExecutable(child, projectKey, projectName, packageRel, pkgName, SsisSearchSurfaces.EventHandlers, ehScope);
            }
        }

        private void IndexExecutable(
            DtsxExecutable exec,
            string projectKey,
            string projectName,
            string packageRel,
            string pkgName,
            string surface,
            string parentScope)
        {
            var execId = !string.IsNullOrWhiteSpace(exec.DtsId) ? exec.DtsId : exec.RefId;
            var execName = string.IsNullOrWhiteSpace(exec.ObjectName) ? exec.CreationName : exec.ObjectName;
            var scopeLabel = $"{parentScope} › {execName}";

            var execRefs = new List<SsisSemanticSymbolRef>();
            var componentText = string.IsNullOrWhiteSpace(exec.Description)
                ? $"{execName} ({exec.CreationName})"
                : $"{execName} ({exec.CreationName}) — {exec.Description}";

            // Inspect RawObjectData for Execute SQL, Script Task variables, and task-level connections
            if (exec.RawObjectData is not null)
            {
                IndexExecutableObjectData(exec, execId, execName, scopeLabel, projectKey, projectName, packageRel, pkgName, surface, execRefs);
            }

            AddEntry(new SsisIndexedEntry(
                Category: SsisSearchCategories.Components,
                ProjectKey: projectKey,
                ProjectName: projectName,
                PackageRelativePath: packageRel,
                PackageName: pkgName,
                Surface: surface,
                NodeId: execId,
                ParentTaskId: null,
                ScriptRelativePath: null,
                SymbolName: execName,
                LocationLabel: scopeLabel,
                SearchableText: componentText,
                DeclarationKind: SsisSymbolKinds.Component,
                DeclarationNamespace: string.Empty,
                DeclarationName: execName,
                DeclarationId: execId,
                SymbolRefs: execRefs));

            // Executable PropertyExpressions
            foreach (var expr in exec.PropertyExpressions)
            {
                if (IsSecretKeyName(expr.Name)) continue;
                IndexExpressionEntry(
                    expr.Expression,
                    projectKey,
                    projectName,
                    packageRel,
                    pkgName,
                    surface,
                    execId,
                    parentTaskId: null,
                    symbolName: execName,
                    locationLabel: $"{scopeLabel} › PropertyExpression[{expr.Name}]");
            }

            // Executable Variables
            IndexVariables(exec.Variables, projectKey, projectName, packageRel, pkgName, scopeLabel);

            // Executable Precedence Constraints
            IndexPrecedenceConstraints(exec.PrecedenceConstraints, projectKey, projectName, packageRel, pkgName, surface, scopeLabel);

            // Data Flow Pipeline
            if (exec.DataFlow is not null)
            {
                IndexDataFlowPipeline(exec.DataFlow, execId, scopeLabel, projectKey, projectName, packageRel, pkgName);
            }

            // Nested Executables (Sequence / ForLoop / ForEachLoop)
            foreach (var child in exec.Executables)
            {
                token.ThrowIfCancellationRequested();
                IndexExecutable(child, projectKey, projectName, packageRel, pkgName, surface, scopeLabel);
            }

            // Executable Event Handlers
            foreach (var eh in exec.EventHandlers)
            {
                token.ThrowIfCancellationRequested();
                IndexEventHandler(eh, projectKey, projectName, packageRel, pkgName, scopeLabel);
            }
        }

        private void IndexExecutableObjectData(
            DtsxExecutable exec,
            string execId,
            string execName,
            string scopeLabel,
            string projectKey,
            string projectName,
            string packageRel,
            string pkgName,
            string surface,
            List<SsisSemanticSymbolRef> execRefs)
        {
            var raw = exec.RawObjectData!;
            foreach (var el in EnumerateNonSensitiveElements(raw))
            {
                var local = el.Name.LocalName;

                // Execute SQL Task (<SQLTask:SqlTaskData ...>)
                if (local.Equals("SqlTaskData", StringComparison.OrdinalIgnoreCase))
                {
                    var sqlConn = GetAttrByLocalName(el, "Connection");
                    if (!string.IsNullOrWhiteSpace(sqlConn))
                    {
                        var connName = ExtractConnectionRefName(sqlConn);
                        execRefs.Add(new SsisSemanticSymbolRef(
                            SsisSymbolKinds.Connection,
                            string.Empty,
                            connName,
                            sqlConn,
                            SsisReferenceKinds.ConnectionBinding,
                            Offset: -1,
                            Length: 0));
                    }

                    var sqlSource = GetAttrByLocalName(el, "SqlStatementSource");
                    var sqlSourceType = GetAttrByLocalName(el, "SqlStatementSourceType");
                    var sqlRefs = new List<SsisSemanticSymbolRef>();

                    if (!string.IsNullOrWhiteSpace(sqlConn))
                    {
                        sqlRefs.Add(new SsisSemanticSymbolRef(
                            SsisSymbolKinds.Connection,
                            string.Empty,
                            ExtractConnectionRefName(sqlConn),
                            sqlConn,
                            SsisReferenceKinds.ConnectionBinding,
                            Offset: -1,
                            Length: 0));
                    }

                    // Parameter & Result bindings
                    foreach (var binding in el.Elements())
                    {
                        if (IsSensitiveElement(binding)) continue;
                        var bName = binding.Name.LocalName;
                        if (bName.Equals("ParameterBinding", StringComparison.OrdinalIgnoreCase)
                            || bName.Equals("ResultBinding", StringComparison.OrdinalIgnoreCase))
                        {
                            var varName = GetAttrByLocalName(binding, "DtsVariableName");
                            if (!string.IsNullOrWhiteSpace(varName))
                            {
                                var (vNs, vName) = SplitVariableName(varName);
                                var vKind = vNs.StartsWith('$') ? SsisSymbolKinds.Parameter : SsisSymbolKinds.Variable;
                                var sym = new SsisSemanticSymbolRef(vKind, vNs, vName, varName, SsisReferenceKinds.VariableBinding, -1, 0);
                                sqlRefs.Add(sym);
                                execRefs.Add(sym);
                            }
                        }
                    }

                    if (!string.IsNullOrWhiteSpace(sqlSource))
                    {
                        if (string.Equals(sqlSourceType, "Variable", StringComparison.OrdinalIgnoreCase))
                        {
                            var (vNs, vName) = SplitVariableName(sqlSource);
                            var vKind = vNs.StartsWith('$') ? SsisSymbolKinds.Parameter : SsisSymbolKinds.Variable;
                            sqlRefs.Add(new SsisSemanticSymbolRef(vKind, vNs, vName, sqlSource, SsisReferenceKinds.VariableBinding, 0, sqlSource.Length));
                        }
                        else
                        {
                            ExtractSqlTableRefs(sqlSource, sqlRefs);
                        }

                        AddEntry(new SsisIndexedEntry(
                            Category: SsisSearchCategories.Sql,
                            ProjectKey: projectKey,
                            ProjectName: projectName,
                            PackageRelativePath: packageRel,
                            PackageName: pkgName,
                            Surface: surface,
                            NodeId: execId,
                            ParentTaskId: null,
                            ScriptRelativePath: null,
                            SymbolName: execName,
                            LocationLabel: $"{scopeLabel} › SqlStatementSource",
                            SearchableText: sqlSource,
                            DeclarationKind: null,
                            DeclarationNamespace: null,
                            DeclarationName: null,
                            DeclarationId: null,
                            SymbolRefs: sqlRefs));
                    }
                }
                // Script Task (<ScriptProject ReadOnlyVariables="..." ReadWriteVariables="...">)
                else if (local.Equals("ScriptProject", StringComparison.OrdinalIgnoreCase))
                {
                    var ro = GetAttrByLocalName(el, "ReadOnlyVariables");
                    var rw = GetAttrByLocalName(el, "ReadWriteVariables");
                    CollectCommaSeparatedVariableRefs(ro, execRefs);
                    CollectCommaSeparatedVariableRefs(rw, execRefs);

                    if (!string.IsNullOrWhiteSpace(ro) || !string.IsNullOrWhiteSpace(rw))
                    {
                        var summaryParts = new List<string>();
                        if (!string.IsNullOrWhiteSpace(ro)) summaryParts.Add($"ReadOnlyVariables={ro}");
                        if (!string.IsNullOrWhiteSpace(rw)) summaryParts.Add($"ReadWriteVariables={rw}");
                        var summary = string.Join("; ", summaryParts);
                        var scriptVarRefs = new List<SsisSemanticSymbolRef>();
                        CollectCommaSeparatedVariableRefsWithOffsets(summary, ro, scriptVarRefs);
                        CollectCommaSeparatedVariableRefsWithOffsets(summary, rw, scriptVarRefs);

                        AddEntry(new SsisIndexedEntry(
                            Category: SsisSearchCategories.Scripts,
                            ProjectKey: projectKey,
                            ProjectName: projectName,
                            PackageRelativePath: packageRel,
                            PackageName: pkgName,
                            Surface: surface,
                            NodeId: execId,
                            ParentTaskId: null,
                            ScriptRelativePath: null,
                            SymbolName: execName,
                            LocationLabel: $"{scopeLabel} › Script Variables",
                            SearchableText: summary,
                            DeclarationKind: null,
                            DeclarationNamespace: null,
                            DeclarationName: null,
                            DeclarationId: null,
                            SymbolRefs: scriptVarRefs));
                    }
                }
                // Generic task connection attributes (e.g. ExecutePackageTask, FileSystemTask, SendMailTask)
                else
                {
                    foreach (var attr in el.Attributes())
                    {
                        var attrLocal = attr.Name.LocalName;
                        if (IsSecretKeyName(attrLocal)) continue;
                        if (attrLocal.Equals("Connection", StringComparison.OrdinalIgnoreCase)
                            || attrLocal.Equals("ConnectionName", StringComparison.OrdinalIgnoreCase)
                            || attrLocal.Equals("ConnectionManagerID", StringComparison.OrdinalIgnoreCase)
                            || attrLocal.Equals("SmtpConnection", StringComparison.OrdinalIgnoreCase))
                        {
                            if (!string.IsNullOrWhiteSpace(attr.Value))
                            {
                                execRefs.Add(new SsisSemanticSymbolRef(
                                    SsisSymbolKinds.Connection,
                                    string.Empty,
                                    ExtractConnectionRefName(attr.Value),
                                    attr.Value,
                                    SsisReferenceKinds.ConnectionBinding,
                                    -1,
                                    0));
                            }
                        }
                    }
                }
            }
        }

        private void IndexDataFlowPipeline(
            DtsxDataFlowPipeline pipeline,
            string dataFlowTaskId,
            string dataFlowScope,
            string projectKey,
            string projectName,
            string packageRel,
            string pkgName)
        {
            foreach (var comp in pipeline.Components)
            {
                token.ThrowIfCancellationRequested();
                var compId = !string.IsNullOrWhiteSpace(comp.RefId) ? comp.RefId : comp.Id;
                var compName = string.IsNullOrWhiteSpace(comp.Name) ? comp.ComponentClassId : comp.Name;
                var compScope = $"{dataFlowScope} › {compName}";

                var compRefs = new List<SsisSemanticSymbolRef>();
                var connSummary = new List<string>();
                foreach (var conn in comp.Connections)
                {
                    if (!string.IsNullOrWhiteSpace(conn.ConnectionManagerRefId))
                    {
                        var cmName = ExtractConnectionRefName(conn.ConnectionManagerRefId);
                        compRefs.Add(new SsisSemanticSymbolRef(
                            SsisSymbolKinds.Connection,
                            string.Empty,
                            cmName,
                            conn.ConnectionManagerRefId,
                            SsisReferenceKinds.ConnectionBinding,
                            -1,
                            0));
                        connSummary.Add(cmName);
                    }
                    if (!string.IsNullOrWhiteSpace(conn.ConnectionManagerId))
                    {
                        compRefs.Add(new SsisSemanticSymbolRef(
                            SsisSymbolKinds.Connection,
                            string.Empty,
                            ExtractConnectionRefName(conn.ConnectionManagerId),
                            conn.ConnectionManagerId,
                            SsisReferenceKinds.ConnectionBinding,
                            -1,
                            0));
                    }
                }

                // Index component properties (STRICTLY skipping encrypted/sensitive properties!)
                foreach (var prop in comp.Properties)
                {
                    if (IsSensitiveOrEncryptedProperty(prop)) continue;
                    var val = prop.Value;
                    if (string.IsNullOrWhiteSpace(val)) continue;

                    if (SqlComponentPropertyNames.Contains(prop.Name))
                    {
                        var sqlRefs = new List<SsisSemanticSymbolRef>();
                        if (prop.Name.Equals("OpenRowset", StringComparison.OrdinalIgnoreCase)
                            || prop.Name.Equals("TableOrViewName", StringComparison.OrdinalIgnoreCase))
                        {
                            var trimmedTable = val.Trim();
                            sqlRefs.Add(new SsisSemanticSymbolRef(
                                SsisSymbolKinds.Table,
                                string.Empty,
                                trimmedTable,
                                trimmedTable,
                                SsisReferenceKinds.Sql,
                                0,
                                trimmedTable.Length));
                        }
                        else
                        {
                            ExtractSqlTableRefs(val, sqlRefs);
                        }

                        AddEntry(new SsisIndexedEntry(
                            Category: SsisSearchCategories.Sql,
                            ProjectKey: projectKey,
                            ProjectName: projectName,
                            PackageRelativePath: packageRel,
                            PackageName: pkgName,
                            Surface: SsisSearchSurfaces.DataFlow,
                            NodeId: compId,
                            ParentTaskId: dataFlowTaskId,
                            ScriptRelativePath: null,
                            SymbolName: compName,
                            LocationLabel: $"{compScope} › {prop.Name}",
                            SearchableText: val,
                            DeclarationKind: null,
                            DeclarationNamespace: null,
                            DeclarationName: null,
                            DeclarationId: null,
                            SymbolRefs: sqlRefs));
                    }
                    else if (SqlVariablePropertyNames.Contains(prop.Name))
                    {
                        var (vNs, vName) = SplitVariableName(val);
                        var vKind = vNs.StartsWith('$') ? SsisSymbolKinds.Parameter : SsisSymbolKinds.Variable;
                        var sym = new SsisSemanticSymbolRef(vKind, vNs, vName, val, SsisReferenceKinds.VariableBinding, 0, val.Length);
                        compRefs.Add(sym);

                        AddEntry(new SsisIndexedEntry(
                            Category: SsisSearchCategories.Sql,
                            ProjectKey: projectKey,
                            ProjectName: projectName,
                            PackageRelativePath: packageRel,
                            PackageName: pkgName,
                            Surface: SsisSearchSurfaces.DataFlow,
                            NodeId: compId,
                            ParentTaskId: dataFlowTaskId,
                            ScriptRelativePath: null,
                            SymbolName: compName,
                            LocationLabel: $"{compScope} › {prop.Name}",
                            SearchableText: val,
                            DeclarationKind: null,
                            DeclarationNamespace: null,
                            DeclarationName: null,
                            DeclarationId: null,
                            SymbolRefs: [sym]));
                    }
                    else if (ExpressionPropertyNames.Contains(prop.Name))
                    {
                        IndexExpressionEntry(
                            val,
                            projectKey,
                            projectName,
                            packageRel,
                            pkgName,
                            SsisSearchSurfaces.DataFlow,
                            compId,
                            parentTaskId: dataFlowTaskId,
                            symbolName: compName,
                            locationLabel: $"{compScope} › {prop.Name}");
                    }
                    else if (ScriptVariablePropertyNames.Contains(prop.Name))
                    {
                        var varRefs = new List<SsisSemanticSymbolRef>();
                        CollectCommaSeparatedVariableRefsWithOffsets(val, val, varRefs);
                        compRefs.AddRange(varRefs);
                        if (varRefs.Count > 0)
                        {
                            AddEntry(new SsisIndexedEntry(
                                Category: SsisSearchCategories.Scripts,
                                ProjectKey: projectKey,
                                ProjectName: projectName,
                                PackageRelativePath: packageRel,
                                PackageName: pkgName,
                                Surface: SsisSearchSurfaces.DataFlow,
                                NodeId: compId,
                                ParentTaskId: dataFlowTaskId,
                                ScriptRelativePath: null,
                                SymbolName: compName,
                                LocationLabel: $"{compScope} › {prop.Name}",
                                SearchableText: $"{prop.Name}={val}",
                                DeclarationKind: null,
                                DeclarationNamespace: null,
                                DeclarationName: null,
                                DeclarationId: null,
                                SymbolRefs: varRefs));
                        }
                    }
                }

                // Index component itself (with connections summary & description)
                var compSummary = new StringBuilder();
                compSummary.Append(compName).Append(" (").Append(comp.ComponentClassId).Append(')');
                if (connSummary.Count > 0) compSummary.Append(" [").Append(string.Join(", ", connSummary)).Append(']');
                if (!string.IsNullOrWhiteSpace(comp.Description)) compSummary.Append(" — ").Append(comp.Description);

                AddEntry(new SsisIndexedEntry(
                    Category: SsisSearchCategories.Components,
                    ProjectKey: projectKey,
                    ProjectName: projectName,
                    PackageRelativePath: packageRel,
                    PackageName: pkgName,
                    Surface: SsisSearchSurfaces.DataFlow,
                    NodeId: compId,
                    ParentTaskId: dataFlowTaskId,
                    ScriptRelativePath: null,
                    SymbolName: compName,
                    LocationLabel: compScope,
                    SearchableText: compSummary.ToString(),
                    DeclarationKind: SsisSymbolKinds.Component,
                    DeclarationNamespace: string.Empty,
                    DeclarationName: compName,
                    DeclarationId: compId,
                    SymbolRefs: compRefs));

                // Index Derived Column / Conditional Split expressions nested inside outputs & outputColumns
                foreach (var output in comp.Outputs)
                {
                    IndexNestedColumnExpressions(output.UnknownElements, compScope, output.Name, compId, dataFlowTaskId, projectKey, projectName, packageRel, pkgName);
                    foreach (var col in output.OutputColumns)
                    {
                        IndexNestedColumnExpressions(col.UnknownElements, compScope, col.Name, compId, dataFlowTaskId, projectKey, projectName, packageRel, pkgName);
                    }
                }

                foreach (var input in comp.Inputs)
                {
                    IndexNestedColumnExpressions(input.UnknownElements, compScope, input.Name, compId, dataFlowTaskId, projectKey, projectName, packageRel, pkgName);
                    foreach (var col in input.InputColumns)
                    {
                        IndexNestedColumnExpressions(col.UnknownElements, compScope, col.Name, compId, dataFlowTaskId, projectKey, projectName, packageRel, pkgName);
                    }
                }
            }
        }

        private void IndexNestedColumnExpressions(
            IReadOnlyList<XElement> elements,
            string compScope,
            string itemName,
            string compId,
            string dataFlowTaskId,
            string projectKey,
            string projectName,
            string packageRel,
            string pkgName)
        {
            string? friendly = null;
            string? rawExpr = null;

            foreach (var root in elements)
            {
                foreach (var propEl in EnumerateNonSensitiveElements(root))
                {
                    if (!propEl.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase)) continue;
                    if (IsSensitiveElement(propEl)) continue;
                    var pName = propEl.Attribute("name")?.Value;
                    if (string.IsNullOrWhiteSpace(pName) || IsSecretKeyName(pName)) continue;

                    if (pName.Equals("FriendlyExpression", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrWhiteSpace(propEl.Value))
                    {
                        friendly = propEl.Value;
                    }
                    else if ((pName.Equals("Expression", StringComparison.OrdinalIgnoreCase)
                              || pName.Equals("EvaluationExpression", StringComparison.OrdinalIgnoreCase))
                             && !string.IsNullOrWhiteSpace(propEl.Value))
                    {
                        rawExpr = propEl.Value;
                    }
                }
            }

            // Prefer FriendlyExpression when present (it uses readable column/variable names instead of #{lineageId});
            // fall back to Expression otherwise.
            var chosen = !string.IsNullOrWhiteSpace(friendly) ? friendly : rawExpr;
            if (!string.IsNullOrWhiteSpace(chosen))
            {
                IndexExpressionEntry(
                    chosen,
                    projectKey,
                    projectName,
                    packageRel,
                    pkgName,
                    SsisSearchSurfaces.DataFlow,
                    compId,
                    parentTaskId: dataFlowTaskId,
                    symbolName: string.IsNullOrWhiteSpace(itemName) ? "Expression" : itemName,
                    locationLabel: $"{compScope} › {itemName}");
            }
        }

        private void IndexExpressionEntry(
            string expression,
            string projectKey,
            string projectName,
            string? packageRel,
            string? packageName,
            string surface,
            string? nodeId,
            string? parentTaskId,
            string symbolName,
            string locationLabel)
        {
            if (string.IsNullOrWhiteSpace(expression)) return;

            // Redact any inline secret connection-string key/value pairs (e.g. PropertyExpression[ConnectionString])
            // before parsing or storing SearchableText so variable/parameter offsets stay exact while secrets never enter the index.
            var safeExpression = RedactInlineConnectionSecrets(expression);

            var refs = new List<SsisSemanticSymbolRef>();
            try
            {
                var parsed = SsisExpressionParser.Parse(safeExpression);
                foreach (var r in parsed.References)
                {
                    if (r.IsColumn) continue;
                    var kind = r.Namespace.StartsWith('$') ? SsisSymbolKinds.Parameter : SsisSymbolKinds.Variable;
                    refs.Add(new SsisSemanticSymbolRef(
                        kind,
                        r.Namespace,
                        r.Name,
                        r.Token,
                        SsisReferenceKinds.Expression,
                        r.Start,
                        r.Length));
                }
            }
            catch
            {
                // Keep searchable text even if expression syntax has errors.
            }

            AddEntry(new SsisIndexedEntry(
                Category: SsisSearchCategories.Expressions,
                ProjectKey: projectKey,
                ProjectName: projectName,
                PackageRelativePath: packageRel,
                PackageName: packageName,
                Surface: surface,
                NodeId: nodeId,
                ParentTaskId: parentTaskId,
                ScriptRelativePath: null,
                SymbolName: symbolName,
                LocationLabel: locationLabel,
                SearchableText: safeExpression,
                DeclarationKind: null,
                DeclarationNamespace: null,
                DeclarationName: null,
                DeclarationId: null,
                SymbolRefs: refs));
        }

        private void IndexExternalScripts(string canonicalProjectDir, string projectKey, string projectName)
        {
            if (!SsisPathGuard.TryResolveContainedPath(canonicalProjectDir, "scripts", out var scriptsDir, out _)
                || !Directory.Exists(scriptsDir))
            {
                return;
            }

            var pathComparer = OperatingSystem.IsLinux() ? StringComparer.Ordinal : StringComparer.OrdinalIgnoreCase;
            var visitedDirs = new HashSet<string>(pathComparer);
            var canonicalStart = ResolveCanonicalDirectory(scriptsDir);
            visitedDirs.Add(canonicalStart);

            var pending = new Queue<string>();
            pending.Enqueue(scriptsDir);

            while (pending.Count > 0)
            {
                token.ThrowIfCancellationRequested();
                var dir = pending.Dequeue();

                IEnumerable<string> files;
                try
                {
                    files = Directory.EnumerateFiles(dir, "*.cs", SearchOption.TopDirectoryOnly);
                }
                catch
                {
                    continue;
                }

                foreach (var file in files)
                {
                    token.ThrowIfCancellationRequested();
                    if (!SsisPathGuard.TryResolveContainedPath(canonicalProjectDir, file, out var safeFile, out _))
                        continue;

                    if (!TryReadBoundedUtf8File(safeFile, SsisSearchLimits.MaxScriptFileBytes, out var content))
                        continue;

                    if (!TryConsumeFileBudget()) return;

                    var rel = Path.GetRelativePath(canonicalProjectDir, safeFile).Replace('\\', '/');
                    var parts = rel.Split('/', StringSplitOptions.RemoveEmptyEntries);
                    var pkgName = parts.Length >= 2 ? parts[1] : null;
                    var taskName = parts.Length >= 3 ? parts[2] : Path.GetFileNameWithoutExtension(safeFile);
                    var fileName = Path.GetFileName(safeFile);

                    var scriptRefs = ExtractScriptSymbolRefs(content);
                    AddEntry(new SsisIndexedEntry(
                        Category: SsisSearchCategories.Scripts,
                        ProjectKey: projectKey,
                        ProjectName: projectName,
                        PackageRelativePath: null,
                        PackageName: pkgName,
                        Surface: SsisSearchSurfaces.Script,
                        NodeId: taskName,
                        ParentTaskId: null,
                        ScriptRelativePath: rel,
                        SymbolName: fileName,
                        LocationLabel: rel,
                        SearchableText: content,
                        DeclarationKind: null,
                        DeclarationNamespace: null,
                        DeclarationName: null,
                        DeclarationId: null,
                        SymbolRefs: scriptRefs));
                }

                IEnumerable<string> subdirs;
                try
                {
                    subdirs = Directory.EnumerateDirectories(dir);
                }
                catch
                {
                    continue;
                }

                foreach (var sub in subdirs)
                {
                    var name = Path.GetFileName(sub);
                    if (name.Equals(".git", StringComparison.OrdinalIgnoreCase)
                        || name.Equals("bin", StringComparison.OrdinalIgnoreCase)
                        || name.Equals("obj", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    if (!SsisPathGuard.TryResolveContainedPath(canonicalProjectDir, sub, out var safeSub, out _))
                        continue;

                    var canonicalSub = ResolveCanonicalDirectory(safeSub);
                    if (!visitedDirs.Add(canonicalSub))
                        continue;

                    if (visitedDirs.Count > SsisSearchLimits.MaxDirectoriesPerProject)
                    {
                        filesTruncated = true;
                        return;
                    }

                    pending.Enqueue(safeSub);
                }
            }
        }

        private static string ResolveCanonicalDirectory(string path)
        {
            try
            {
                var info = new DirectoryInfo(path);
                var target = info.ResolveLinkTarget(returnFinalTarget: true);
                return Path.GetFullPath(target?.FullName ?? path).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            }
            catch
            {
                return Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            }
        }

        private static bool TryReadBoundedUtf8File(string path, int maxBytes, out string content)
        {
            content = string.Empty;
            try
            {
                using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                if (stream.CanSeek && stream.Length > maxBytes)
                    return false;

                using var ms = new MemoryStream(stream.CanSeek ? (int)Math.Min(stream.Length, maxBytes) : 4096);
                var buffer = new byte[16_384];
                var totalRead = 0;
                while (true)
                {
                    var remaining = (maxBytes + 1) - totalRead;
                    var toRead = Math.Min(buffer.Length, remaining);
                    var n = stream.Read(buffer, 0, toRead);
                    if (n <= 0) break;
                    totalRead += n;
                    if (totalRead > maxBytes)
                        return false;
                    ms.Write(buffer, 0, n);
                }

                content = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
                if (content.Length > 0 && content[0] == '\uFEFF')
                {
                    content = content[1..];
                }
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static List<SsisSemanticSymbolRef> ExtractScriptSymbolRefs(string code)
        {
            var refs = new List<SsisSemanticSymbolRef>();
            if (string.IsNullOrEmpty(code)) return refs;

            try
            {
                foreach (Match m in ScriptDtsVarRegex.Matches(code))
                {
                    var raw = m.Groups[1].Value;
                    var (ns, name) = SplitVariableName(raw);
                    var kind = ns.StartsWith('$') ? SsisSymbolKinds.Parameter : SsisSymbolKinds.Variable;
                    refs.Add(new SsisSemanticSymbolRef(kind, ns, name, raw, SsisReferenceKinds.Script, m.Index, m.Length));
                }

                foreach (Match m in ScriptDtsConnRegex.Matches(code))
                {
                    var raw = m.Groups[1].Value;
                    refs.Add(new SsisSemanticSymbolRef(
                        SsisSymbolKinds.Connection,
                        string.Empty,
                        ExtractConnectionRefName(raw),
                        raw,
                        SsisReferenceKinds.Script,
                        m.Index,
                        m.Length));
                }

                foreach (Match m in ScriptVariablesMemberRegex.Matches(code))
                {
                    var name = m.Groups[1].Value;
                    refs.Add(new SsisSemanticSymbolRef(
                        SsisSymbolKinds.Variable,
                        string.Empty,
                        name,
                        m.Value,
                        SsisReferenceKinds.Script,
                        m.Index,
                        m.Length));
                }
            }
            catch (RegexMatchTimeoutException)
            {
                // Bounded timeout: keep partial refs collected so far.
            }

            return refs;
        }

        private static void ExtractSqlTableRefs(string sql, List<SsisSemanticSymbolRef> target)
        {
            if (string.IsNullOrWhiteSpace(sql)) return;
            try
            {
                foreach (Match m in SqlTableRefRegex.Matches(sql))
                {
                    var g = m.Groups[1];
                    if (!g.Success || string.IsNullOrWhiteSpace(g.Value)) continue;
                    var raw = g.Value.Trim();
                    target.Add(new SsisSemanticSymbolRef(
                        SsisSymbolKinds.Table,
                        string.Empty,
                        raw,
                        raw,
                        SsisReferenceKinds.Sql,
                        g.Index,
                        g.Length));
                }
            }
            catch (RegexMatchTimeoutException)
            {
                // Keep partial refs.
            }
        }

        private static void CollectCommaSeparatedVariableRefs(string? csv, List<SsisSemanticSymbolRef> target)
        {
            if (string.IsNullOrWhiteSpace(csv)) return;
            foreach (var item in csv.Split(',', StringSplitOptions.RemoveEmptyEntries))
            {
                var trimmed = item.Trim();
                if (trimmed.Length == 0) continue;
                var (ns, name) = SplitVariableName(trimmed);
                var kind = ns.StartsWith('$') ? SsisSymbolKinds.Parameter : SsisSymbolKinds.Variable;
                target.Add(new SsisSemanticSymbolRef(kind, ns, name, trimmed, SsisReferenceKinds.VariableBinding, -1, 0));
            }
        }

        private static void CollectCommaSeparatedVariableRefsWithOffsets(string haystack, string? csv, List<SsisSemanticSymbolRef> target)
        {
            if (string.IsNullOrWhiteSpace(csv)) return;
            var searchFrom = 0;
            foreach (var item in csv.Split(',', StringSplitOptions.RemoveEmptyEntries))
            {
                var trimmed = item.Trim();
                if (trimmed.Length == 0) continue;
                var idx = haystack.IndexOf(trimmed, searchFrom, StringComparison.Ordinal);
                if (idx >= 0) searchFrom = idx + trimmed.Length;
                var (ns, name) = SplitVariableName(trimmed);
                var kind = ns.StartsWith('$') ? SsisSymbolKinds.Parameter : SsisSymbolKinds.Variable;
                target.Add(new SsisSemanticSymbolRef(kind, ns, name, trimmed, SsisReferenceKinds.VariableBinding, idx, trimmed.Length));
            }
        }

        private static (string Namespace, string Name) SplitVariableName(string raw)
        {
            var inner = raw.Trim();
            if (inner.StartsWith("@[", StringComparison.Ordinal) && inner.EndsWith(']') && inner.Length > 3)
            {
                inner = inner[2..^1].Trim();
            }
            else if (inner.StartsWith('@') && inner.Length > 1)
            {
                inner = inner[1..].Trim();
            }

            var sep = inner.IndexOf("::", StringComparison.Ordinal);
            if (sep >= 0)
            {
                return (inner[..sep].Trim(), inner[(sep + 2)..].Trim());
            }
            return (string.Empty, inner);
        }

        private static string ExtractConnectionRefName(string raw)
        {
            var trimmed = raw.Trim();
            const string marker = ".ConnectionManagers[";
            var idx = trimmed.IndexOf(marker, StringComparison.OrdinalIgnoreCase);
            if (idx >= 0 && trimmed.EndsWith(']'))
            {
                return trimmed[(idx + marker.Length)..^1].Trim();
            }
            return trimmed;
        }

        private static string? GetAttrByLocalName(XElement element, string localName) =>
            element.Attributes().FirstOrDefault(a => a.Name.LocalName.Equals(localName, StringComparison.OrdinalIgnoreCase))?.Value;

        private static string SanitizeIfConnectionStringLike(string value)
        {
            if (string.IsNullOrEmpty(value)) return value;
            if (value.Contains('=') && value.Contains(';'))
            {
                return SanitizeConnectionStringForSearch(value);
            }
            return value;
        }

        private static bool IsSensitiveOrEncryptedProperty(DtsxComponentProperty prop)
        {
            if (string.Equals(prop.State, "encrypted", StringComparison.OrdinalIgnoreCase))
                return true;

            if (IsSecretKeyName(prop.Name))
                return true;

            foreach (var (name, value) in prop.UnknownAttributes)
            {
                if (name.LocalName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
                    && (value.Trim() is "1" or "-1" || value.Trim().Equals("true", StringComparison.OrdinalIgnoreCase)))
                {
                    return true;
                }
                if (name.LocalName.Equals("Salt", StringComparison.OrdinalIgnoreCase)
                    || name.LocalName.Equals("IV", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }

            if (prop.RawElement is not null && ContainsSensitiveOrEncryptedSubtree(prop.RawElement))
                return true;

            return false;
        }

        private static bool ContainsSensitiveOrEncryptedSubtree(XElement element) =>
            element.DescendantsAndSelf().Any(IsSensitiveElement);

        private static IEnumerable<XElement> EnumerateNonSensitiveElements(XElement root)
        {
            var stack = new Stack<XElement>();
            stack.Push(root);
            while (stack.Count > 0)
            {
                var current = stack.Pop();
                if (IsSensitiveElement(current)) continue;
                yield return current;
                foreach (var child in current.Elements().Reverse())
                {
                    stack.Push(child);
                }
            }
        }

        private static bool IsSensitiveElement(XElement element)
        {
            if (element.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase)
                || element.Name.LocalName.Equals("Password", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }

            var hasSalt = false;
            var hasIv = false;
            foreach (var attr in element.Attributes())
            {
                if (attr.Name.LocalName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
                    && (attr.Value.Trim() is "1" or "-1" || attr.Value.Trim().Equals("true", StringComparison.OrdinalIgnoreCase)))
                {
                    return true;
                }
                if (attr.Name.LocalName.Equals("state", StringComparison.OrdinalIgnoreCase)
                    && attr.Value.Equals("encrypted", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
                if (attr.Name.LocalName.Equals("Salt", StringComparison.Ordinal)) hasSalt = true;
                else if (attr.Name.LocalName.Equals("IV", StringComparison.Ordinal)) hasIv = true;
            }
            return hasSalt && hasIv;
        }

        private static bool HasEncryptedXml(XDocument doc) =>
            doc.Root is not null && doc.Root.DescendantsAndSelf().Any(HasEncryptionMarker);

        private static bool HasEncryptionMarker(XElement element)
        {
            if (element.Name.LocalName.Equals("EncryptedData", StringComparison.Ordinal))
                return true;
            var hasSalt = false;
            var hasIv = false;
            foreach (var attr in element.Attributes())
            {
                if (attr.Name.LocalName.Equals("Salt", StringComparison.Ordinal)) hasSalt = true;
                else if (attr.Name.LocalName.Equals("IV", StringComparison.Ordinal)) hasIv = true;
                if (hasSalt && hasIv) return true;
            }
            return false;
        }
    }
}
