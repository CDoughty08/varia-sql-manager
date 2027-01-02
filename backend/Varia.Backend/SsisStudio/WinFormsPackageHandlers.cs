using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Packaging;

namespace Varia.Backend.SsisStudio;

internal static class WinFormsProtectionInspector
{
    /// <summary>
    /// Reads declared SSIS <c>ProtectionLevel</c> from either the Format 8 root attribute
    /// (<c>DTS:ProtectionLevel</c>) or the Format 2/6 direct-child element
    /// (<c>&lt;DTS:Property DTS:Name="ProtectionLevel"&gt;</c>).
    /// </summary>
    public static bool TryReadDeclaredProtectionLevel(XDocument doc, out SsisProtectionLevel level)
    {
        level = default;
        var root = doc.Root;
        if (root is null) return false;

        var attrVal = root.Attribute(SsisNamespaces.Dts + "ProtectionLevel")?.Value
            ?? root.Attribute("ProtectionLevel")?.Value;
        if (SsisEnumParsing.TryParseProtectionLevel(attrVal, out level))
            return true;

        foreach (var child in root.Elements())
        {
            if (!child.Name.LocalName.Equals("Property", StringComparison.Ordinal)) continue;
            var propName = child.Attribute(SsisNamespaces.Dts + "Name")?.Value
                ?? child.Attribute("Name")?.Value;
            if (string.Equals(propName, "ProtectionLevel", StringComparison.OrdinalIgnoreCase))
            {
                if (SsisEnumParsing.TryParseProtectionLevel(child.Value.Trim(), out level))
                    return true;
            }
        }

        return false;
    }

    public static bool IsUserKey(SsisProtectionLevel level) =>
        level is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey;
}

/// <summary>
/// Reads a package's logical XML for in-memory Windows WinForms IDtsTaskUI/IDtsComponentUI editing,
/// failing closed on UserKey (DPAPI) or locked password-protected packages so secrets can never be
/// downgraded or exposed.
/// </summary>
internal sealed class ReadPackageXmlHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public const int MaxXmlChars = 14 * 1024 * 1024;

    public string MethodName => "ssisStudio.readPackageXml";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioReadPackageXmlArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var requiresIsolatedWindowsHost = false;
        string PrepareForExecution(DtsxPackage package, string original, bool preserveUserKey)
        {
            // Editors also read package XML. Only the live Run/Validate callers supply a script list.
            if (args.CompiledScripts is null && !args.UseConnectionPasswords) return original;
            var compiled = SsisDeployService.LoadCompiledScriptInputs(canonicalRoot, args.CompiledScripts);
            requiresIsolatedWindowsHost = IspacBuilder.PrepareScriptsForExecution(canonicalRoot, resolvedPkg, package, compiled,
                args.ForLocalDotNet ? ScriptExecutionTarget.LocalDotNet : ScriptExecutionTarget.Windows);
            var changed = compiled is not null;
            if (args.UseConnectionPasswords && !preserveUserKey)
            {
                var packageRelativePath = Path.GetRelativePath(canonicalRoot, resolvedPkg).Replace('\\', '/');
                foreach (var connection in package.ConnectionManagers)
                {
                    var merged = SsisConnectionSecretHelper.ExecutionConnectionString(
                        state, args.SolutionSessionId, args.ProjectKey, connection, null, packageRelativePath);
                    if (merged is null) continue;
                    connection.StripSensitive();
                    connection.ConnectionString = merged;
                    changed = true;
                }
            }
            var snapshot = changed ? DtsxSerializer.Write(package, DtsxSaveMode.MixedTeam, stripSensitive: false) : original;
            if (snapshot.Length > MaxXmlChars)
                throw new RequestException("RESPONSE_TOO_LARGE", "Package XML for execution exceeds the in-memory transfer limit.");
            return snapshot;
        }

        var fileSha256 = SsisFileRevisions.HashFile(resolvedPkg);
        var doc = SsisXml.LoadFile(canonicalRoot, resolvedPkg);
        var xml = SsisXml.WriteCanonical(doc);
        var hasDeclaredProt = WinFormsProtectionInspector.TryReadDeclaredProtectionLevel(doc, out var declaredProt);
        var rootIsEncrypted = doc.Root is not null
            && doc.Root.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase);
        var looksPasswordEncrypted = IspacBuilder.LooksPasswordEncrypted(xml);
        var isRootDpapi = rootIsEncrypted && !looksPasswordEncrypted;
        var isRootExecutable = doc.Root is not null
            && doc.Root.Name.LocalName.Equals("Executable", StringComparison.Ordinal);
        // ManagedDTS and DtsxSerializer.Parse default an omitted ProtectionLevel on <DTS:Executable> to EncryptSensitiveWithUserKey (1).
        var isDefaultOmittedUserKey = !hasDeclaredProt && isRootExecutable && !rootIsEncrypted && !looksPasswordEncrypted;
        var isDeclaredUserKey = hasDeclaredProt && WinFormsProtectionInspector.IsUserKey(declaredProt);
        var isUserKey = isRootDpapi || isDeclaredUserKey || isDefaultOmittedUserKey || IspacBuilder.HasDpapiEncryptedPayload(doc);

        var allowUserKey = args.AllowUserKeyForLocalHost || args.AllowUserKeyForRemoteApp;
        if (isUserKey)
        {
            if (!allowUserKey)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    "UserKey (DPAPI) encrypted packages require local Windows SSIS or Tier 2B RDS RemoteApp (Windows AD user session) and cannot be edited through other remote hosts without risking encryption downgrade.");
            }

            if (xml.Length > MaxXmlChars)
                throw new RequestException("RESPONSE_TOO_LARGE", "Package XML exceeds the in-memory transfer limit of the Windows SSIS editor.");

            if (isRootDpapi)
            {
                return Task.FromResult<object>(new SsisStudioReadPackageXmlResult(
                    PackageName: Path.GetFileNameWithoutExtension(resolvedPkg),
                    ProtectionLevel: SsisProtectionLevel.EncryptAllWithUserKey.ToString(),
                    CleanGitMode: false,
                    PackageXml: xml,
                    FileSha256: fileSha256,
                    RequiresIsolatedWindowsHost: true));
            }

            var parsedUserKey = DtsxSerializer.Parse(xml);
            var effectiveUserKeyProt = hasDeclaredProt ? declaredProt : SsisProtectionLevel.EncryptSensitiveWithUserKey;
            var hasDesignTimeUserKey = doc.Root?.Element(SsisNamespaces.Dts + "DesignTimeProperties") is not null;
            return Task.FromResult<object>(new SsisStudioReadPackageXmlResult(
                PackageName: parsedUserKey.ObjectName,
                ProtectionLevel: effectiveUserKeyProt.ToString(),
                CleanGitMode: !hasDesignTimeUserKey,
                PackageXml: PrepareForExecution(parsedUserKey, xml, preserveUserKey: true),
                FileSha256: fileSha256,
                RequiresIsolatedWindowsHost: requiresIsolatedWindowsHost));
        }

        if (SsisProjectInspector.HasEncryptedXml(doc) || (hasDeclaredProt && SsisProjectInspector.RequiresPassword(declaredProt)))
        {
            if (string.IsNullOrWhiteSpace(args.SolutionSessionId)
                || string.IsNullOrWhiteSpace(args.ProjectKey)
                || !state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var cachedPassword))
            {
                throw new SsisCoreException(
                    SsisErrorCodes.InvalidPassword,
                    "Encrypted package requires an unlocked project session before opening in the Windows SSIS editor.");
            }
            if (SsisProjectInspector.HasEncryptedXml(doc))
                xml = state.PasswordCrypto.DecryptPackageXml(xml, cachedPassword.AsSpan());
        }

        var parsed = DtsxSerializer.Parse(xml);
        if (parsed.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            if (!allowUserKey)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    "UserKey (DPAPI) encrypted packages require local Windows SSIS or Tier 2B RDS RemoteApp (Windows AD user session) and cannot be edited through other remote hosts.");
            }
        }

        if (xml.Length > MaxXmlChars)
            throw new RequestException("RESPONSE_TOO_LARGE", "Package XML exceeds the in-memory transfer limit of the Windows SSIS editor.");

        var hasDesignTime = doc.Root?.Element(SsisNamespaces.Dts + "DesignTimeProperties") is not null;
        var result = new SsisStudioReadPackageXmlResult(
            PackageName: parsed.ObjectName,
            ProtectionLevel: parsed.ProtectionLevel.ToString(),
            CleanGitMode: !hasDesignTime,
            PackageXml: PrepareForExecution(parsed, xml, WinFormsProtectionInspector.IsUserKey(parsed.ProtectionLevel)),
            FileSha256: fileSha256,
            RequiresIsolatedWindowsHost: requiresIsolatedWindowsHost);
        return Task.FromResult<object>(result);
    }
}

/// <summary>
/// Receives modified package XML returned in memory from Windows Varia.SsisHost WinForms editing,
/// re-parses and canonically serializes it via Varia.Ssis.Core (preserving Clean Git Mode), and enforces
/// strict fail-closed encryption rules so UserKey or password-protected packages can never lose encryption
/// or be written in plaintext. Request frames are marked sensitive and zeroed on both sides.
/// </summary>
internal sealed class ApplyPackageXmlHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public const int MaxDecompressedBytes = 32 * 1024 * 1024;
    public const int MaxGzipBase64Chars = 5_000_000;

    public string MethodName => "ssisStudio.applyPackageXml";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioApplyPackageXmlArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var hasPlain = !string.IsNullOrEmpty(args.PackageXml);
        var hasGzip = !string.IsNullOrEmpty(args.PackageXmlGzipBase64);
        if (hasPlain == hasGzip)
            throw new RequestException("INVALID_PARAMS", "Provide exactly one of 'packageXml' or 'packageXmlGzipBase64'.");

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        using var fileLock = await state.AcquireFileLockAsync(resolvedPkg, token).ConfigureAwait(false);
        PackageFileGuard.RequireUnchanged(resolvedPkg, args.BaseSha256);

        // 1. Inspect existing on-disk package to enforce fail-closed encryption invariants BEFORE accepting edits.
        var existingDoc = SsisXml.LoadFile(canonicalRoot, resolvedPkg);
        var existingCanonicalXml = SsisXml.WriteCanonical(existingDoc);
        var hasExistingProt = WinFormsProtectionInspector.TryReadDeclaredProtectionLevel(existingDoc, out var existingProt);
        var existingRootEncrypted = existingDoc.Root is not null
            && existingDoc.Root.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase);
        var existingLooksPassword = IspacBuilder.LooksPasswordEncrypted(existingCanonicalXml);
        var existingIsRootDpapi = existingRootEncrypted && !existingLooksPassword;
        var existingIsRootExecutable = existingDoc.Root is not null
            && existingDoc.Root.Name.LocalName.Equals("Executable", StringComparison.Ordinal);
        var existingIsDefaultOmittedUserKey = !hasExistingProt && existingIsRootExecutable && !existingRootEncrypted && !existingLooksPassword;
        var existingIsDeclaredUserKey = hasExistingProt && WinFormsProtectionInspector.IsUserKey(existingProt);
        var existingIsUserKey = existingIsRootDpapi || existingIsDeclaredUserKey || existingIsDefaultOmittedUserKey || IspacBuilder.HasDpapiEncryptedPayload(existingDoc);

        var allowUserKey = args.AllowUserKeyForLocalHost || args.AllowUserKeyForRemoteApp;
        if (existingIsUserKey)
        {
            if (!allowUserKey)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    "UserKey (DPAPI) encrypted packages cannot be overwritten in plaintext.");
            }

            // Decode modified XML returned by local Windows or Tier 2B RDS RemoteApp ManagedDTS WinForms host, preserving DPAPI payloads intact.
            var incomingUserKeyXml = hasPlain
                ? args.PackageXml!
                : DecodeBoundedGzipBase64(args.PackageXmlGzipBase64!);

            if (Encoding.UTF8.GetByteCount(incomingUserKeyXml) > MaxDecompressedBytes)
                throw new RequestException("TOO_LARGE", "Modified package XML exceeds the 32 MiB limit.");

            var incomingDoc = SsisXml.Parse(incomingUserKeyXml);
            var incomingRootEncrypted = incomingDoc.Root is not null
                && incomingDoc.Root.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase);
            var incomingLooksPassword = IspacBuilder.LooksPasswordEncrypted(incomingUserKeyXml);
            var incomingIsRootDpapi = incomingRootEncrypted && !incomingLooksPassword;
            var hasIncomingProt = WinFormsProtectionInspector.TryReadDeclaredProtectionLevel(incomingDoc, out var incomingProt);

            // Never allow WinForms round-trip to downgrade EncryptAllWithUserKey or EncryptSensitiveWithUserKey to plaintext!
            if (existingIsRootDpapi || SsisCiphertext.IsWholeFile(existingDoc.Root) || (hasExistingProt && existingProt == SsisProtectionLevel.EncryptAllWithUserKey))
            {
                if (!incomingIsRootDpapi)
                {
                    throw new SsisCoreException(
                        SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                        "Refusing to save: modified XML downgraded EncryptAllWithUserKey (DPAPI) protection.");
                }

                var preservedAllXml = SsisXml.WriteCanonical(incomingDoc);
                PackageGraphMapper.WriteTextAtomic(canonicalRoot, resolvedPkg, preservedAllXml);
                return new SsisStudioApplyPackageXmlResult(
                    Saved: true,
                    ExecutableCount: 0,
                    ProtectionLevel: SsisProtectionLevel.EncryptAllWithUserKey.ToString(),
                    FileSha256: SsisFileRevisions.HashText(preservedAllXml));
            }

            if (incomingRootEncrypted && !incomingIsRootDpapi)
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    "Refusing to save: unexpected encrypted root element for UserKey package.");
            }

            if (incomingIsRootDpapi)
            {
                var upgradedAllXml = SsisXml.WriteCanonical(incomingDoc);
                PackageGraphMapper.WriteTextAtomic(canonicalRoot, resolvedPkg, upgradedAllXml);
                return new SsisStudioApplyPackageXmlResult(
                    Saved: true,
                    ExecutableCount: 0,
                    ProtectionLevel: SsisProtectionLevel.EncryptAllWithUserKey.ToString(),
                    FileSha256: SsisFileRevisions.HashText(upgradedAllXml));
            }

            if (hasIncomingProt && incomingProt is not (SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey))
            {
                throw new SsisCoreException(
                    SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                    $"Refusing to save: modified XML downgraded UserKey protection to '{incomingProt}'.");
            }

            if (incomingDoc.Root is not null && !hasIncomingProt)
            {
                // ManagedDTS omits DTS:ProtectionLevel when it equals the default 1 (EncryptSensitiveWithUserKey).
                incomingDoc.Root.SetAttributeValue(
                    SsisNamespaces.Dts + "ProtectionLevel",
                    ((int)SsisProtectionLevel.EncryptSensitiveWithUserKey).ToString(System.Globalization.CultureInfo.InvariantCulture));
            }

            var existingHasDesignTimeUk = existingDoc.Root?.Element(SsisNamespaces.Dts + "DesignTimeProperties") is not null;
            var cleanGitUk = args.CleanGitMode ?? !existingHasDesignTimeUk;
            if (cleanGitUk)
            {
                incomingDoc.Root?.Element(SsisNamespaces.Dts + "DesignTimeProperties")?.Remove();
            }

            var execCountUk = incomingDoc.Root?
                .Element(SsisNamespaces.Dts + "Executables")?
                .Elements(SsisNamespaces.Dts + "Executable")
                .Count() ?? 0;

            var preservedUserKeyXml = SsisXml.WriteCanonical(incomingDoc);
            PackageGraphMapper.WriteTextAtomic(canonicalRoot, resolvedPkg, preservedUserKeyXml);
            var resultProt = hasIncomingProt ? incomingProt : SsisProtectionLevel.EncryptSensitiveWithUserKey;
            return new SsisStudioApplyPackageXmlResult(
                Saved: true,
                ExecutableCount: execCountUk,
                ProtectionLevel: resultProt.ToString(),
                FileSha256: SsisFileRevisions.HashText(preservedUserKeyXml));
        }

        string? effectivePassword = null;
        var existingEncryptedOnDisk = SsisProjectInspector.HasEncryptedXml(existingDoc);
        if (!existingEncryptedOnDisk) SsisCiphertext.RequireReadable(existingDoc, Path.GetFileName(resolvedPkg));
        var existingRequiresPassword = existingEncryptedOnDisk || (hasExistingProt && SsisProjectInspector.RequiresPassword(existingProt));
        if (existingRequiresPassword)
        {
            if (string.IsNullOrWhiteSpace(args.SolutionSessionId)
                || string.IsNullOrWhiteSpace(args.ProjectKey)
                || !state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var cached))
            {
                throw new SsisCoreException(
                    SsisErrorCodes.InvalidPassword,
                    "Password-protected package requires an unlocked project session before saving changes from the Windows SSIS editor.");
            }
            effectivePassword = cached;
            if (!hasExistingProt && existingEncryptedOnDisk)
            {
                // Decrypt existing header to learn the exact ProtectionLevel (EncryptSensitiveWithPassword vs EncryptAllWithPassword).
                var existingPlain = state.PasswordCrypto.DecryptPackageXml(SsisXml.WriteCanonical(existingDoc), cached.AsSpan());
                var existingParsed = DtsxSerializer.Parse(existingPlain);
                existingProt = existingParsed.ProtectionLevel;
                hasExistingProt = true;
                if (existingProt is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
                {
                    throw new SsisCoreException(
                        SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                        "UserKey (DPAPI) encrypted packages cannot be overwritten in plaintext.");
                }
            }
        }

        // 2. Decode modified XML safely (bounded decompression cap against zip bombs).
        var incomingXml = hasPlain
            ? args.PackageXml!
            : DecodeBoundedGzipBase64(args.PackageXmlGzipBase64!);

        if (Encoding.UTF8.GetByteCount(incomingXml) > MaxDecompressedBytes)
            throw new RequestException("TOO_LARGE", "Modified package XML exceeds the 32 MiB limit.");

        // 3. Re-parse through Varia.Ssis.Core (DtdProcessing.Prohibit, XmlResolver=null) for canonical round-trip.
        var parsed = DtsxSerializer.Parse(incomingXml);

        if (parsed.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new SsisCoreException(
                SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                "Cannot save a package with UserKey (DPAPI) protection level through Varia.Ssis.Core.");
        }

        // Never allow WinForms edit to downgrade an encrypted password-protected package to plaintext!
        var effectiveProtectionLevel = (hasExistingProt && SsisProjectInspector.RequiresPassword(existingProt))
            ? existingProt
            : parsed.ProtectionLevel;
        if (SsisProjectInspector.RequiresPassword(effectiveProtectionLevel) && string.IsNullOrEmpty(effectivePassword))
        {
            throw new SsisCoreException(
                SsisErrorCodes.InvalidPassword,
                "Password-protected package requires an unlocked project session before saving.");
        }
        parsed.ProtectionLevel = effectiveProtectionLevel;

        var existingHasDesignTime = existingDoc.Root?.Element(SsisNamespaces.Dts + "DesignTimeProperties") is not null;
        var cleanGit = args.CleanGitMode ?? !existingHasDesignTime;
        var saveMode = cleanGit ? DtsxSaveMode.CleanGit : DtsxSaveMode.MixedTeam;

        // The native editor may have already omitted the passwords in the returned XML.
        if (effectiveProtectionLevel is SsisProtectionLevel.DontSaveSensitive or SsisProtectionLevel.ServerStorage)
            SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, DtsxSerializer.Parse(existingCanonicalXml), args.ConfirmedPasswordRemoval);
        var canonicalXml = DtsxSerializer.Write(parsed, saveMode);
        if (SsisProjectInspector.RequiresPassword(effectiveProtectionLevel))
        {
            canonicalXml = state.PasswordCrypto.EncryptPackageXml(canonicalXml, effectivePassword!.AsSpan(), effectiveProtectionLevel);
        }

        PackageGraphMapper.WriteTextAtomic(canonicalRoot, resolvedPkg, canonicalXml);

        return new SsisStudioApplyPackageXmlResult(
            Saved: true,
            ExecutableCount: parsed.Executables.Count,
            ProtectionLevel: effectiveProtectionLevel.ToString(),
            FileSha256: SsisFileRevisions.HashText(canonicalXml));
    }

    private static string DecodeBoundedGzipBase64(string base64)
    {
        if (base64.Length > MaxGzipBase64Chars)
            throw new RequestException("TOO_LARGE", "Compressed package XML exceeds the allowed request size.");
        byte[] compressed;
        try { compressed = Convert.FromBase64String(base64); }
        catch (FormatException)
        {
            throw new RequestException("INVALID_PARAMS", "Parameter 'packageXmlGzipBase64' is not valid base64.");
        }
        try
        {
            using var input = new MemoryStream(compressed, writable: false);
            using var gzip = new GZipStream(input, CompressionMode.Decompress);
            using var output = new MemoryStream();
            var buffer = new byte[16 * 1024];
            var total = 0;
            int read;
            while ((read = gzip.Read(buffer, 0, buffer.Length)) > 0)
            {
                total += read;
                if (total > MaxDecompressedBytes)
                    throw new RequestException("TOO_LARGE", "Decompressed package XML exceeds the 32 MiB limit.");
                output.Write(buffer, 0, read);
            }
            return Encoding.UTF8.GetString(output.ToArray());
        }
        catch (InvalidDataException)
        {
            throw new RequestException("INVALID_PARAMS", "Parameter 'packageXmlGzipBase64' is not valid gzip data.");
        }
    }
}
