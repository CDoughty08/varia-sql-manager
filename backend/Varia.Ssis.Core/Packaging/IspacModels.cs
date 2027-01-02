using Varia.Ssis.Core.Scripts;

namespace Varia.Ssis.Core.Packaging;

public static class IspacLimits
{
    /// <summary>Hard 256 MiB streaming uncompressed cap across an entire <c>.ispac</c> archive.</summary>
    public const long MaxUncompressedBytes = 256L * 1024 * 1024;
    /// <summary>Hard 256 MiB cap for any single archive entry (fits self-contained Tier B EncryptAllWithPassword packages).</summary>
    public const long MaxSingleEntryBytes = 256L * 1024 * 1024;
    /// <summary>Hard cap on total ZIP entries in a single <c>.ispac</c> archive.</summary>
    public const int MaxEntries = 1024;
    /// <summary>Hard 256 MiB cap on raw downloaded <c>.ispac</c> archive bytes.</summary>
    public const long MaxArchiveFileBytes = 256L * 1024 * 1024;
    /// <summary>Bounded 256 MiB-char XML limits shared across build, encrypt, decrypt, diff, and .ispac re-import.</summary>
    public static SsisXmlLimits LargePackageXmlLimits { get; } = new(MaxCharacters: MaxSingleEntryBytes);

    public const string ArchiveTooLargeErrorCode = "SSIS_ARCHIVE_TOO_LARGE";
    public const string DuplicateEntryErrorCode = "SSIS_ARCHIVE_DUPLICATE_ENTRY";
    public const string DisallowedEntryErrorCode = "SSIS_ARCHIVE_DISALLOWED_ENTRY";
    public const string LockedProjectErrorCode = "SSIS_LOCKED_PROJECT";

    /// <summary>Fixed canonical timestamp written to OPC <c>.ispac</c> entries for byte-for-byte determinism.</summary>
    public static readonly DateTimeOffset CanonicalEntryTimestamp = new(2000, 1, 1, 0, 0, 0, TimeSpan.Zero);

    public const string ContentTypesEntryName = "[Content_Types].xml";
    public const string ProjectManifestEntryName = "@Project.manifest";
    public const string ProjectParamsEntryName = "Project.params";

    public const string OpcContentTypesXml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>" +
        "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">" +
        "<Default Extension=\"dtsx\" ContentType=\"text/xml\" />" +
        "<Default Extension=\"conmgr\" ContentType=\"text/xml\" />" +
        "<Default Extension=\"params\" ContentType=\"text/xml\" />" +
        "<Default Extension=\"manifest\" ContentType=\"text/xml\" />" +
        "</Types>";

    /// <summary>
    /// Strict OPC <c>.ispac</c> entry allowlist: only <c>[Content_Types].xml</c>, <c>@Project.manifest</c>,
    /// <c>Project.params</c>, <c>*.conmgr</c>, and <c>*.dtsx</c> are accepted.
    /// </summary>
    public static bool IsAllowlistedEntry(string normalizedEntryName)
    {
        if (string.IsNullOrWhiteSpace(normalizedEntryName))
        {
            return false;
        }

        // OPC .ispac parts live at the archive root; reject subdirectories to prevent arbitrary tree smuggling.
        if (normalizedEntryName.Contains('/', StringComparison.Ordinal)
            || normalizedEntryName.Contains('\\', StringComparison.Ordinal))
        {
            return false;
        }

        if (normalizedEntryName.Equals(ContentTypesEntryName, StringComparison.OrdinalIgnoreCase)
            || normalizedEntryName.Equals(ProjectManifestEntryName, StringComparison.OrdinalIgnoreCase)
            || normalizedEntryName.Equals(ProjectParamsEntryName, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        return normalizedEntryName.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase)
            || normalizedEntryName.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// Returns <see langword="true"/> for standard OPC package metadata parts (<c>_rels/.rels</c>,
    /// <c>_rels/*.rels</c>, <c>docProps/*.xml</c>) emitted by SSDT / <c>System.IO.Packaging</c>.
    /// </summary>
    public static bool IsOpcMetadataEntry(string normalizedEntryName)
    {
        if (string.IsNullOrWhiteSpace(normalizedEntryName))
        {
            return false;
        }

        var parts = normalizedEntryName.Split('/');
        if (parts.Length != 2 || string.IsNullOrWhiteSpace(parts[1]))
        {
            return false;
        }

        if (parts[0].Equals("_rels", StringComparison.OrdinalIgnoreCase))
        {
            return parts[1].EndsWith(".rels", StringComparison.OrdinalIgnoreCase);
        }

        if (parts[0].Equals("docProps", StringComparison.OrdinalIgnoreCase))
        {
            return parts[1].EndsWith(".xml", StringComparison.OrdinalIgnoreCase);
        }

        return false;
    }
}

/// <summary>
/// Compiled Tier A or Tier B script binary artifact to inject into staged <c>.dtsx</c> copies inside <c>bin/</c>.
/// Source <c>.dtsx</c> files in Git are never mutated.
/// </summary>
public sealed record IspacCompiledScriptInput(
    string PackageName,
    string TargetId,
    string Tier,
    byte[] CompiledAssemblyBytes,
    string? AssemblyName = null,
    IReadOnlyList<SsisScriptSourceItem>? Sources = null,
    byte[]? TierBWorkerBytes = null,
    string? TierBWorkerFileName = null,
    string? TierBDeliveryMode = null);

public enum ScriptExecutionTarget { Windows, LocalDotNet }

public sealed record IspacBuildRequest(
    string SolutionRoot,
    string ProjectPath,
    string Configuration = "Development",
    SsisProtectionLevel? ProtectionLevelOverride = null,
    string? Password = null,
    string? SourcePassword = null,
    SsisCipherAlgorithm CipherAlgorithm = SsisCipherAlgorithm.Aes256Cbc,
    string? OutputDirectory = null,
    IReadOnlyList<IspacCompiledScriptInput>? CompiledScripts = null,
    bool CleanGitStripDesignTime = true,
    bool AllowUserKeyForLocalHost = false,
    ScriptExecutionTarget? ScriptTarget = null,
    string? ExecutionPackageName = null);

public sealed record IspacTierBDiagnostic(
    string PackageName,
    string ScriptName,
    string SourcePath,
    string TargetFramework,
    string DeliveryMode,
    string ProxyPathParameter,
    RuntimeDeploymentMode RuntimeDeployment = RuntimeDeploymentMode.FrameworkDependent);

public sealed record IspacBuildResult(
    string ProjectName,
    string IspacPath,
    string StagedBinDirectory,
    long SizeBytes,
    string Sha256Hex,
    SsisProtectionLevel ProtectionLevel,
    SsisTargetServerVersion TargetServerVersion,
    IReadOnlyList<string> PackageNames,
    IReadOnlyList<string> ConnectionManagerNames,
    int ProjectParameterCount,
    int InjectedScriptCount,
    IReadOnlyList<IspacTierBDiagnostic> TierBScripts,
    bool HasProxyPathParameter,
    IReadOnlyList<string> Warnings);

public sealed record PackageDeploymentExportRequest(
    string SolutionRoot,
    string ProjectPath,
    string Configuration = "Development",
    SsisProtectionLevel? ProtectionLevelOverride = null,
    string? Password = null,
    string? SourcePassword = null,
    SsisCipherAlgorithm CipherAlgorithm = SsisCipherAlgorithm.Aes256Cbc,
    string? OutputDirectory = null,
    string? MsdbFolderPath = null,
    IReadOnlyList<IspacCompiledScriptInput>? CompiledScripts = null);

public sealed record PackageDeploymentExportResult(
    string ProjectName,
    string ExportDirectory,
    IReadOnlyList<string> ExportedPackagePaths,
    string DtsConfigPath,
    string MsdbManifestPath,
    long SizeBytes,
    SsisProtectionLevel ProtectionLevel,
    SsisTargetServerVersion TargetServerVersion,
    IReadOnlyList<string> ConnectionManagerNames,
    int ProjectParameterCount,
    int InjectedScriptCount,
    IReadOnlyList<IspacTierBDiagnostic> TierBScripts,
    bool HasProxyPathParameter,
    IReadOnlyList<string> Warnings);

public enum IspacDiffChangeKind
{
    Added = 0,
    Removed = 1,
    Modified = 2,
    Unchanged = 3,
}

public sealed record IspacDiffItem(
    string Category,
    string Name,
    IspacDiffChangeKind Change,
    string Detail);

public sealed record IspacDiffResult(
    bool IsNewProject,
    long? RemoteRevisionLsn,
    string? RemoteLastDeployed,
    int AddedCount,
    int RemovedCount,
    int ModifiedCount,
    int UnchangedCount,
    IReadOnlyList<IspacDiffItem> Items);

public sealed record IspacImportRequest(
    string IspacPath,
    string DestinationRoot,
    string? ProjectNameOverride = null,
    string? Password = null,
    bool CleanGitMode = true,
    bool ExtractScripts = true,
    bool CreateSolution = true,
    long MaxUncompressedBytes = IspacLimits.MaxUncompressedBytes,
    int MaxEntries = IspacLimits.MaxEntries);

public sealed record IspacImportResult(
    string ProjectName,
    string DestinationRoot,
    string? SolutionPath,
    string ProjectFilePath,
    SsisProtectionLevel ProtectionLevel,
    SsisTargetServerVersion TargetServerVersion,
    IReadOnlyList<string> ImportedPackages,
    IReadOnlyList<string> ImportedConnectionManagers,
    int ProjectParameterCount,
    int ExtractedScriptCount,
    long TotalUncompressedBytes,
    IReadOnlyList<string> Warnings);
