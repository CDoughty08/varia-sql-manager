using System.Text.Json;
using Varia.Ssis.Core;

namespace Varia.Backend.SsisStudio;

/// <summary>Refuses a save based on a version of the file that another program has replaced since.</summary>
internal static class PackageFileGuard
{
    public const string FileChanged = "SSIS_FILE_CHANGED";

    /// <summary>
    /// Call with the file's lock held, before it is read for the save. No <paramref name="baseSha256"/> means the caller
    /// asked for no check; a missing file is left to the save itself to report.
    /// </summary>
    public static void RequireUnchanged(string path, string? baseSha256)
    {
        if (baseSha256 is null) return;
        SsisStudioLimits.RequireBounded(baseSha256, "baseSha256", SsisFileRevisions.Sha256HexChars);
        if (SsisFileRevisions.HashFile(path) is { } current && !SsisFileRevisions.IsOwnRevision(path, baseSha256, current))
            throw new RequestException(FileChanged, "The file was changed outside Varia SQL Manager.");
    }
}

/// <summary>Compares the versions open editors hold with the packages on disk. Reads and hashes only.</summary>
internal sealed class CheckPackageFilesHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    private const int MaxFiles = 256;
    private const int MaxKnownPerFile = 256;

    public string MethodName => "ssisStudio.checkPackageFiles";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        var args = SsisStudioLimits.Deserialize<SsisStudioCheckPackageFilesArgs>(parameters, json);
        if (args.Files is null || args.Files.Count > MaxFiles)
            throw new RequestException("INVALID_PARAMS", $"At most {MaxFiles} files can be checked at a time.");

        var states = new List<SsisStudioPackageFileStateDto>(args.Files.Count);
        foreach (var file in args.Files)
        {
            token.ThrowIfCancellationRequested();
            SsisStudioLimits.RequireBounded(file.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
            SsisStudioLimits.RequireBounded(file.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
            if (file.Known is null || file.Known.Count > MaxKnownPerFile)
                throw new RequestException("INVALID_PARAMS", $"At most {MaxKnownPerFile} versions of a file can be checked.");
            foreach (var known in file.Known) SsisStudioLimits.RequireBounded(known, "known", SsisFileRevisions.Sha256HexChars);
            try { states.Add(await CheckAsync(file, token).ConfigureAwait(false)); }
            // One file another program holds, or a link the path guard refuses, must not hide the other packages' answers.
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or SsisCoreException) { states.Add(new("unreadable")); }
        }
        return new SsisStudioCheckPackageFilesResult(states);
    }

    private async Task<SsisStudioPackageFileStateDto> CheckAsync(SsisStudioPackageFileDto file, CancellationToken token)
    {
        // A workspace folder that is gone, or a drive that is offline.
        if (!Directory.Exists(file.RootPath)) return new("missing");
        var path = SsisPathGuard.ResolveContainedPath(SsisPathGuard.CanonicalizeRoot(file.RootPath), file.PackagePath);
        if (!path.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase) && !path.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Only packages and connection managers can be checked.");
        // A save of Varia's own between its write and its record of it would look like an outside change.
        using var fileLock = await state.AcquireFileLockAsync(path, token).ConfigureAwait(false);
        if (SsisFileRevisions.HashFile(path) is not { } current) return new("missing");
        return new(file.Known.TrueForAll(known => SsisFileRevisions.IsOwnRevision(path, known, current)) ? "unchanged" : "changed", current);
    }
}
