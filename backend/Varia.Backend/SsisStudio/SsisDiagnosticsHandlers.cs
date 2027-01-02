using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Diagnostics;
using Varia.Ssis.Core.Packaging;

namespace Varia.Backend.SsisStudio;

/// <summary>
/// Bounded in-memory chunk store for large (&gt; 10 MiB) validation <c>.ispac</c> streams built strictly in memory
/// by <see cref="BuildValidationProjectStreamHandler"/>. Every stored byte buffer is zeroed via
/// <see cref="CryptographicOperations.ZeroMemory"/> immediately on final-chunk completion, explicit abort,
/// expiry eviction, <see cref="ClearAll"/>, or <see cref="Dispose"/>.
/// </summary>
internal sealed class ValidationProjectStreamStore : IDisposable
{
    public const int InlineMaxBytes = 10 * 1024 * 1024;
    public const int DefaultChunkBytes = 4 * 1024 * 1024;
    public const int MaxStreamBytes = 64 * 1024 * 1024;
    public const long MaxTotalStoreBytes = 128L * 1024 * 1024;
    public const int MaxConcurrentStreams = 4;
    private static readonly TimeSpan EntryTtl = TimeSpan.FromMinutes(2);

    private sealed class StreamEntry
    {
        public required string StreamId { get; init; }
        public required byte[] Bytes { get; init; }
        public required int ChunkBytes { get; init; }
        public required int ChunkCount { get; init; }
        public required bool[] ReadMask { get; init; }
        public int ReadCount { get; set; }
        public DateTime CreatedUtc { get; init; }
    }

    private readonly object gate = new();
    private readonly Dictionary<string, StreamEntry> entries = new(StringComparer.Ordinal);
    private long totalBytes;

    public (string StreamId, int ChunkCount, int ChunkBytes) Store(byte[] ownedBytes, int chunkBytes = DefaultChunkBytes)
    {
        ArgumentNullException.ThrowIfNull(ownedBytes);
        if (ownedBytes.Length == 0 || ownedBytes.Length > MaxStreamBytes)
        {
            CryptographicOperations.ZeroMemory(ownedBytes);
            throw new RequestException("TOO_LARGE", $"Validation project stream exceeds the {MaxStreamBytes / (1024 * 1024)} MiB in-memory limit.");
        }

        var effectiveChunk = Math.Clamp(chunkBytes, 64 * 1024, DefaultChunkBytes);
        var chunkCount = (ownedBytes.Length + effectiveChunk - 1) / effectiveChunk;
        var streamId = Guid.NewGuid().ToString("N");

        lock (gate)
        {
            PruneExpiredLocked(DateTime.UtcNow);
            if (entries.Count >= MaxConcurrentStreams || totalBytes + ownedBytes.Length > MaxTotalStoreBytes)
            {
                CryptographicOperations.ZeroMemory(ownedBytes);
                throw new RequestException("BUSY", "Too many concurrent SSIS validation streams are active. Wait for an existing validation to complete.");
            }

            entries[streamId] = new StreamEntry
            {
                StreamId = streamId,
                Bytes = ownedBytes,
                ChunkBytes = effectiveChunk,
                ChunkCount = chunkCount,
                ReadMask = new bool[chunkCount],
                CreatedUtc = DateTime.UtcNow,
            };
            totalBytes += ownedBytes.Length;
        }

        return (streamId, chunkCount, effectiveChunk);
    }

    public SsisStudioReadValidationStreamChunkResult ReadChunk(string streamId, int chunkIndex, bool abort = false)
    {
        lock (gate)
        {
            PruneExpiredLocked(DateTime.UtcNow);
            if (!entries.TryGetValue(streamId, out var entry))
            {
                throw new RequestException("NOT_FOUND", "Validation project stream was not found or has expired.");
            }

            if (abort)
            {
                RemoveAndZeroLocked(streamId, entry);
                return new SsisStudioReadValidationStreamChunkResult(
                    StreamId: streamId,
                    ChunkIndex: 0,
                    TotalChunks: entry.ChunkCount,
                    TotalBytes: entry.Bytes.Length,
                    DataBase64: string.Empty,
                    IsLast: true,
                    Aborted: true);
            }

            if (chunkIndex < 0 || chunkIndex >= entry.ChunkCount)
            {
                throw new RequestException("INVALID_PARAMS", $"Chunk index {chunkIndex} is out of range (0..{entry.ChunkCount - 1}).");
            }

            var offset = chunkIndex * entry.ChunkBytes;
            var count = Math.Min(entry.ChunkBytes, entry.Bytes.Length - offset);
            var dataBase64 = Convert.ToBase64String(entry.Bytes, offset, count);

            if (!entry.ReadMask[chunkIndex])
            {
                entry.ReadMask[chunkIndex] = true;
                entry.ReadCount++;
            }

            var isLast = chunkIndex == entry.ChunkCount - 1 || entry.ReadCount >= entry.ChunkCount;
            var totalLen = entry.Bytes.Length;
            var totalChunks = entry.ChunkCount;

            if (entry.ReadCount >= entry.ChunkCount)
            {
                RemoveAndZeroLocked(streamId, entry);
            }

            return new SsisStudioReadValidationStreamChunkResult(
                StreamId: streamId,
                ChunkIndex: chunkIndex,
                TotalChunks: totalChunks,
                TotalBytes: totalLen,
                DataBase64: dataBase64,
                IsLast: isLast,
                Aborted: false);
        }
    }

    public void ClearAll()
    {
        lock (gate)
        {
            foreach (var entry in entries.Values)
            {
                CryptographicOperations.ZeroMemory(entry.Bytes);
            }
            entries.Clear();
            totalBytes = 0;
        }
    }

    public void Dispose() => ClearAll();

    private void PruneExpiredLocked(DateTime nowUtc)
    {
        if (entries.Count == 0) return;
        List<string>? expired = null;
        foreach (var (id, entry) in entries)
        {
            if (nowUtc - entry.CreatedUtc > EntryTtl)
            {
                expired ??= [];
                expired.Add(id);
            }
        }
        if (expired is null) return;
        foreach (var id in expired)
        {
            if (entries.TryGetValue(id, out var entry))
            {
                RemoveAndZeroLocked(id, entry);
            }
        }
    }

    private void RemoveAndZeroLocked(string streamId, StreamEntry entry)
    {
        entries.Remove(streamId);
        totalBytes = Math.Max(0, totalBytes - entry.Bytes.Length);
        CryptographicOperations.ZeroMemory(entry.Bytes);
    }
}

/// <summary>
/// 100% offline, zero-COM SSIS Best-Practices Linter handler (<c>ssisStudio.diagnostics.lintPackage</c>).
/// Safe in Restricted (Untrusted) Mode: never executes COM, external processes, or network calls,
/// respects <c>.varia/linter.json</c> (32 KiB / MaxDepth=16 caps), and never leaks sensitive values.
/// </summary>
internal sealed class LintPackageHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.diagnostics.lintPackage";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioLintPackageArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.ProjectPath is not null)
            SsisStudioLimits.RequireBounded(args.ProjectPath, "projectPath", SsisStudioLimits.MaxPathChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        string? cachedPassword = null;
        if (!string.IsNullOrWhiteSpace(args.SolutionSessionId) && !string.IsNullOrWhiteSpace(args.ProjectKey))
        {
            if (state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var pw))
            {
                cachedPassword = pw;
            }
        }

        // Load package XML safely (decrypting in memory if password-protected & unlocked; failing closed on whole-file DPAPI/locked encryption).
        var pkgDoc = SsisXml.LoadFile(canonicalRoot, resolvedPkg);
        var pkgXml = SsisXml.WriteCanonical(pkgDoc);
        var isRootEncrypted = pkgDoc.Root is not null
            && pkgDoc.Root.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase);

        if (isRootEncrypted || SsisProjectInspector.HasEncryptedXml(pkgDoc))
        {
            if (IspacBuilder.LooksPasswordEncrypted(pkgXml))
            {
                if (string.IsNullOrEmpty(cachedPassword))
                {
                    if (isRootEncrypted)
                    {
                        throw new SsisCoreException(
                            SsisErrorCodes.InvalidPassword,
                            "Password-protected package must be unlocked before linting.");
                    }
                }
                else
                {
                    pkgXml = state.PasswordCrypto.DecryptPackageXml(pkgXml, cachedPassword.AsSpan());
                }
            }
            else if (isRootEncrypted)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    "Whole-package DPAPI UserKey encryption cannot be decrypted offline for linting.");
            }
        }

        var package = DtsxSerializer.Parse(pkgXml);
        // Strip any sensitive values immediately after parsing so secrets cannot linger or appear in diagnostics.
        package.StripSensitive();

        string? projectDir = null;
        SsisProtectionLevel? projectProtectionLevel = null;
        List<ConnectionManagerDocument>? projectConnections = null;

        if (!string.IsNullOrWhiteSpace(args.ProjectPath))
        {
            var resolvedProject = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath);
            if (!resolvedProject.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase))
                throw new RequestException("INVALID_PARAMS", "Project path must end with .dtproj.");

            projectDir = Path.GetDirectoryName(resolvedProject);
            var projDoc = SsisXml.LoadFile(canonicalRoot, resolvedProject);
            var projXml = SsisXml.WriteCanonical(projDoc);

            if (IspacBuilder.LooksPasswordEncrypted(projXml) && !string.IsNullOrEmpty(cachedPassword))
            {
                var provider = state.PasswordCrypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
                projXml = provider.DecryptDtprojXml(projXml, cachedPassword.AsSpan());
            }

            var postProjDoc = SsisXml.Parse(projXml);
            var postProjEncrypted = postProjDoc.Root is not null
                && postProjDoc.Root.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase);

            if (!postProjEncrypted)
            {
                var project = SsisProjectSerializer.Parse(projXml, Path.GetFileNameWithoutExtension(resolvedProject));
                projectProtectionLevel = project.ProtectionLevel;

                if (!string.IsNullOrWhiteSpace(projectDir) && project.ConnectionManagers.Count > 0)
                {
                    projectConnections = [];
                    foreach (var connEntry in project.ConnectionManagers)
                    {
                        token.ThrowIfCancellationRequested();
                        try
                        {
                            var connFull = SsisPathGuard.ResolveContainedPath(projectDir, connEntry.RelativePath);
                            if (!File.Exists(connFull)) continue;
                            var connDoc = SsisXml.LoadFile(canonicalRoot, connFull);
                            var connXml = SsisXml.WriteCanonical(connDoc);
                            if (IspacBuilder.LooksPasswordEncrypted(connXml) && !string.IsNullOrEmpty(cachedPassword))
                            {
                                var provider = state.PasswordCrypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance;
                                connXml = provider.DecryptConnectionManagerXml(connXml, cachedPassword.AsSpan());
                            }
                            var parsedConn = ConnectionManagerSerializer.Parse(connXml);
                            parsedConn.StripSensitive();
                            projectConnections.Add(parsedConn);
                        }
                        catch (Exception)
                        {
                            // Skip locked/unreadable external connection managers gracefully during offline lint.
                        }
                    }
                }
            }
        }

        var lintResult = SsisPackageLinter.Lint(
            package,
            new SsisLintContext(
                SolutionRoot: canonicalRoot,
                PackageFullPath: resolvedPkg,
                ProjectDirectory: projectDir,
                ProjectProtectionLevel: projectProtectionLevel,
                ProjectConnectionManagers: projectConnections));

        var items = lintResult.Diagnostics.Select(d => new SsisStudioDiagnosticItemDto(
            Code: d.Code,
            Severity: d.Severity,
            Source: d.Source,
            Message: d.Message,
            NodeId: d.NodeId,
            RefId: d.RefId,
            ObjectName: d.ObjectName,
            Surface: d.Surface,
            ParentTaskId: d.ParentTaskId,
            RuleTitle: d.RuleTitle)).ToList();

        return Task.FromResult<object>(new SsisStudioLintPackageResult(
            PackageName: package.ObjectName,
            ProtectionLevel: package.ProtectionLevel.ToString(),
            Diagnostics: items,
            ErrorCount: lintResult.ErrorCount,
            WarningCount: lintResult.WarningCount,
            InfoCount: lintResult.InfoCount,
            Truncated: lintResult.Truncated,
            ConfigLoaded: lintResult.ConfigLoaded,
            RulesEvaluated: lintResult.RulesEvaluated));
    }
}

/// <summary>
/// Builds a deterministic in-memory <c>.ispac</c> validation stream via <see cref="IspacBuilder.BuildToStream"/>
/// using <c>ProtectionLevelOverride: SsisProtectionLevel.ServerStorage</c> and the unlocked session password
/// (never writing to <c>bin/</c> or mutating source files, failing closed on locked password projects and DPAPI
/// UserKey payloads via <see cref="IspacBuilder.EnsureNoDpapiPayload"/>).
/// Registered in <c>SqlService.SensitiveResponseMethods</c> and <c>methodPolicies[...].sensitiveResponse: true</c>.
/// </summary>
internal sealed class BuildValidationProjectStreamHandler(
    SsisStudioWorkspaceState state,
    ValidationProjectStreamStore streamStore) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.diagnostics.buildValidationProjectStream";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioBuildValidationProjectStreamArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, "projectPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedProject = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath);
        var resolvedPackage = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedProject.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Project path must end with .dtproj.");
        if (!resolvedPackage.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        string? cachedPassword = null;
        if (!string.IsNullOrWhiteSpace(args.SolutionSessionId) && !string.IsNullOrWhiteSpace(args.ProjectKey))
        {
            if (state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var pw))
            {
                cachedPassword = pw;
            }
        }

        // Inspect project metadata for UserKey protection level when readable (unlocked or unencrypted);
        // locked password-protected .dtproj files fall through to IspacBuilder.BuildToStream so SSIS_LOCKED_PROJECT is raised consistently.
        var projectName = Path.GetFileNameWithoutExtension(resolvedProject);
        var dtprojDoc = SsisXml.LoadFile(canonicalRoot, resolvedProject);
        var dtprojRaw = SsisXml.WriteCanonical(dtprojDoc);
        var dtprojIsRootEncrypted = dtprojDoc.Root is not null
            && dtprojDoc.Root.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase);
        var dtprojCanParseEarly = !dtprojIsRootEncrypted
            || (IspacBuilder.LooksPasswordEncrypted(dtprojRaw) && !string.IsNullOrEmpty(cachedPassword));
        SsisProject? projectModel = null;
        if (dtprojCanParseEarly)
        {
            var dtprojXml = IspacBuilder.LooksPasswordEncrypted(dtprojRaw) && !string.IsNullOrEmpty(cachedPassword)
                ? (state.PasswordCrypto as SsisPasswordCryptoProvider ?? SsisPasswordCryptoProvider.Instance)
                    .DecryptDtprojXml(dtprojRaw, cachedPassword.AsSpan())
                : dtprojRaw;
            projectModel = SsisProjectSerializer.Parse(dtprojXml, projectName);
        }

        var preserveLocalUserKey = args.AllowUserKeyForLocalHost
            && projectModel?.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey;

        // Build strictly in memory (zero writes to bin/ or source files).
        // ServerStorage strips sensitive values. Only live Run/Validate request SQL passwords
        // in the in-memory snapshot. Editor streams remain scrubbed.
        // When AllowUserKeyForLocalHost is explicitly set for local Windows ManagedDTS, preserve UserKey DPAPI
        // protection level and payloads intact so ManagedDTS decrypts natively under the current Windows account.
        var buildRequest = new IspacBuildRequest(
            SolutionRoot: canonicalRoot,
            ProjectPath: resolvedProject,
            Configuration: "Validation",
            ProtectionLevelOverride: preserveLocalUserKey ? null : SsisProtectionLevel.ServerStorage,
            Password: null,
            SourcePassword: cachedPassword,
            CleanGitStripDesignTime: true,
            AllowUserKeyForLocalHost: args.AllowUserKeyForLocalHost,
            CompiledScripts: SsisDeployService.LoadCompiledScriptInputs(canonicalRoot, args.CompiledScripts),
            ExecutionPackageName: args.CompiledScripts is null ? null : Path.GetFileName(resolvedPackage),
            ScriptTarget: args.CompiledScripts is null ? null
                : args.ForLocalDotNet ? ScriptExecutionTarget.LocalDotNet : ScriptExecutionTarget.Windows);

        byte[]? ispacBytes = null;
        var transferredToStore = false;
        MemoryStream? ms = null;
        try
        {
            ms = new MemoryStream();
            var warnings = IspacBuilder.BuildExecutionStream(buildRequest, ms,
                args.UseConnectionPasswords
                    ? (connection, relativePath, packageRelativePath) => SsisConnectionSecretHelper.ExecutionConnectionString(
                        state, args.SolutionSessionId, args.ProjectKey, connection, relativePath, packageRelativePath)
                    : null,
                out var requiresIsolatedWindowsHost, state.PasswordCrypto);

            if (ms.Length == 0 || ms.Length > ValidationProjectStreamStore.MaxStreamBytes)
            {
                throw new RequestException(
                    "TOO_LARGE",
                    $"In-memory validation project stream ({ms.Length:N0} bytes) exceeds the {ValidationProjectStreamStore.MaxStreamBytes / (1024 * 1024)} MiB limit.");
            }

            ispacBytes = ms.ToArray();
            var sha256 = Convert.ToHexStringLower(SHA256.HashData(ispacBytes));
            var packageEntryName = Path.GetFileName(resolvedPackage);

            var inlineThreshold = args.InlineMaxBytes.HasValue
                ? Math.Clamp(args.InlineMaxBytes.Value, 64 * 1024, ValidationProjectStreamStore.InlineMaxBytes)
                : ValidationProjectStreamStore.InlineMaxBytes;

            if (ispacBytes.Length <= inlineThreshold)
            {
                var b64 = Convert.ToBase64String(ispacBytes);
                return Task.FromResult<object>(new SsisStudioBuildValidationProjectStreamResult(
                    ProjectName: projectModel?.Name ?? projectName,
                    PackageEntryName: packageEntryName,
                    TargetServerVersion: (projectModel?.TargetServerVersion ?? SsisTargetServerVersion.SqlServer2022).ToString(),
                    TotalBytes: ispacBytes.Length,
                    Sha256: sha256,
                    Chunked: false,
                    IspacBase64: b64,
                    StreamId: null,
                    ChunkCount: null,
                    ChunkBytes: null,
                    Warnings: [.. warnings],
                    RequiresIsolatedWindowsHost: requiresIsolatedWindowsHost));
            }

            var (streamId, chunkCount, chunkBytes) = streamStore.Store(ispacBytes);
            transferredToStore = true;
            return Task.FromResult<object>(new SsisStudioBuildValidationProjectStreamResult(
                ProjectName: projectModel?.Name ?? projectName,
                PackageEntryName: packageEntryName,
                TargetServerVersion: (projectModel?.TargetServerVersion ?? SsisTargetServerVersion.SqlServer2022).ToString(),
                TotalBytes: ispacBytes.Length,
                Sha256: sha256,
                Chunked: true,
                IspacBase64: null,
                StreamId: streamId,
                ChunkCount: chunkCount,
                ChunkBytes: chunkBytes,
                Warnings: [.. warnings],
                RequiresIsolatedWindowsHost: requiresIsolatedWindowsHost));
        }
        finally
        {
            if (ms is not null)
            {
                if (ms.TryGetBuffer(out var seg) && seg.Array is not null)
                {
                    CryptographicOperations.ZeroMemory(seg.Array.AsSpan(seg.Offset, seg.Count));
                }
                ms.Dispose();
            }
            if (ispacBytes is not null && !transferredToStore)
            {
                CryptographicOperations.ZeroMemory(ispacBytes);
            }
        }
    }
}

/// <summary>
/// Bounded chunked-read sibling for validation project streams larger than 10 MiB
/// (<c>ssisStudio.diagnostics.readValidationProjectStreamChunk</c>).
/// Registered in <c>SqlService.SensitiveResponseMethods</c> and <c>methodPolicies[...].sensitiveResponse: true</c>.
/// </summary>
internal sealed class ReadValidationProjectStreamChunkHandler(
    ValidationProjectStreamStore streamStore) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.diagnostics.readValidationProjectStreamChunk";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioReadValidationStreamChunkArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.StreamId, "streamId", 64);

        var result = streamStore.ReadChunk(args.StreamId, args.ChunkIndex, args.Abort);
        return Task.FromResult<object>(result);
    }
}
