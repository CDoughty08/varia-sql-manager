using System.Text;

namespace Varia.Ssis.Core.Scripts;

public sealed record ScriptTierManifestUpdateResult(
    string SourcePath,
    string ManifestPath,
    string PreviousTier,
    string NewTier,
    string TargetFramework,
    IReadOnlyList<string> UpdatedFiles);

/// <summary>
/// Pure, Roslyn-free manifest &amp; source persistence helper for upgrading an externalized Tier A
/// (<c>net472</c>) script folder to Tier B (<c>$(VariaScriptSdkTargetFramework)</c>) after user confirmation
/// of the Roslyn syntax rewrite produced by <c>Varia.Ssis.ScriptLangHost</c> (<c>scriptLang.migrateTierB</c>).
/// </summary>
public static class ScriptTierManifestUpdater
{
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    public static string ResolveDefaultTierBTargetFramework() =>
        TierBProjectStager.DefaultWorkerTargetFramework;

    public static ScriptTierManifestUpdateResult ApplyTierBMigration(
        string solutionRoot,
        string sourcePath,
        IReadOnlyDictionary<string, string>? updatedSourceFiles = null,
        string? targetFrameworkOverride = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(solutionRoot);
        ArgumentException.ThrowIfNullOrWhiteSpace(sourcePath);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var normalizedSourcePath = SsisPathGuard.NormalizeRelativeSsisPath(sourcePath);
        var folder = SsisPathGuard.ResolveContainedPath(canonicalRoot, normalizedSourcePath);

        if (!Directory.Exists(folder))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, $"Externalized script folder '{normalizedSourcePath}' does not exist.");
        }

        var manifestPath = SsisPathGuard.ResolveContainedPath(folder, SsisScriptManifest.FileName);
        if (!File.Exists(manifestPath))
        {
            throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Script manifest '{SsisScriptManifest.FileName}' was not found in '{normalizedSourcePath}'.");
        }

        var manifestInfo = new FileInfo(manifestPath);
        if (manifestInfo.Length > SsisScriptLimits.MaxManifestBytes)
        {
            throw new SsisCoreException(
                SsisErrorCodes.ScriptFormatError,
                $"Script manifest '{SsisScriptManifest.FileName}' exceeds maximum size of {SsisScriptLimits.MaxManifestBytes} bytes.");
        }

        var manifestJson = File.ReadAllText(manifestPath, Utf8NoBom);
        var manifest = SsisScriptManifestSerializer.Parse(manifestJson);
        if (!string.Equals(manifest.Language, "CSharp", StringComparison.OrdinalIgnoreCase))
        {
            throw new SsisCoreException(
                SsisErrorCodes.ScriptFormatError,
                $"Tier B migration is only supported for CSharp scripts (found '{manifest.Language}').");
        }

        var previousTier = manifest.Tier;
        var effectiveTfm = string.IsNullOrWhiteSpace(targetFrameworkOverride)
            ? ResolveDefaultTierBTargetFramework()
            : targetFrameworkOverride.Trim();

        manifest.Tier = "tierB";
        manifest.TargetFramework = effectiveTfm;
        manifest.RuntimeDeployment ??= "frameworkDependent";

        SsisScriptManifestSerializer.Validate(manifest);
        var serializedManifest = SsisScriptManifestSerializer.Write(manifest);

        // Phase 1: Validate every staged file BEFORE writing anything to disk so validation failures never leave half-migrated state.
        var stagedWrites = new List<(string NormalizedRel, string TargetFile, string NormalizedContent)>();
        if (updatedSourceFiles is not null)
        {
            if (updatedSourceFiles.Count > SsisScriptLimits.MaxSourceItems)
            {
                throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Updated source file count exceeds limit ({SsisScriptLimits.MaxSourceItems}).");
            }

            var seenRelPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            long totalChars = 0;
            foreach (var (relPath, content) in updatedSourceFiles)
            {
                if (content is null)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Updated file '{relPath}' has null content.");
                }

                var normalizedContent = content.Replace("\r\n", "\n");
                if (normalizedContent.Length > SsisScriptLimits.MaxSourceFileChars)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Updated file '{relPath}' exceeds maximum file size.");
                }

                totalChars += normalizedContent.Length;
                if (totalChars > SsisScriptLimits.MaxTotalSourceChars)
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Total updated script source size exceeds limit ({SsisScriptLimits.MaxTotalSourceChars} chars).");
                }

                var normalizedRel = SsisPathGuard.NormalizeRelativeSsisPath(relPath);
                if (!normalizedRel.EndsWith(".cs", StringComparison.OrdinalIgnoreCase))
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Tier B migration may only write .cs source files (rejected '{relPath}').");
                }

                if (!seenRelPaths.Add(normalizedRel))
                {
                    throw new SsisCoreException(SsisErrorCodes.ScriptFormatError, $"Duplicate updated source file path '{normalizedRel}'.");
                }

                var targetFile = SsisPathGuard.ResolveContainedPath(folder, normalizedRel);
                stagedWrites.Add((normalizedRel, targetFile, normalizedContent));
            }
        }

        // Phase 2: All inputs validated — atomically commit source files and manifest.
        var written = new List<string>(stagedWrites.Count + 1);
        foreach (var (normalizedRel, targetFile, normalizedContent) in stagedWrites)
        {
            var parent = Path.GetDirectoryName(targetFile);
            if (!string.IsNullOrEmpty(parent))
            {
                Directory.CreateDirectory(parent);
            }

            WriteAtomicUtf8(targetFile, normalizedContent);
            written.Add(normalizedRel);
        }

        WriteAtomicUtf8(manifestPath, serializedManifest);
        written.Add(SsisScriptManifest.FileName);

        return new ScriptTierManifestUpdateResult(
            SourcePath: normalizedSourcePath,
            ManifestPath: manifestPath,
            PreviousTier: previousTier,
            NewTier: manifest.Tier,
            TargetFramework: effectiveTfm,
            UpdatedFiles: written);
    }

    private static void WriteAtomicUtf8(string targetPath, string content)
    {
        var tmpPath = targetPath + $".{Guid.NewGuid():N}.tmp";
        try
        {
            File.WriteAllText(tmpPath, content, Utf8NoBom);
            File.Move(tmpPath, targetPath, overwrite: true);
        }
        finally
        {
            if (File.Exists(tmpPath))
            {
                try { File.Delete(tmpPath); } catch { /* Best-effort cleanup */ }
            }
        }
    }
}
