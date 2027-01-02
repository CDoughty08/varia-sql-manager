using System.Diagnostics;
using System.Runtime.ExceptionServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Microsoft.Data.SqlClient;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;

namespace Varia.Backend.SsisStudio;

internal sealed record SqlConnectionProbeResult(string ServerVersion, string DataSource, string Database);

internal static partial class SsisConnectionSecretHelper
{
    public const int MaxConnectionStringChars = 8192;
    public const int MaxCreationNameChars = 512;
    public const int MaxDescriptionChars = 2048;
    public const int MaxExpressionNameChars = 256;
    public const int MaxExpressionChars = 8192;
    public const int MaxExpressionsPerConnection = 64;
    public const int MaxDiagnosticChars = 2048;
    public const int MinTimeoutSeconds = 1;
    public const int MaxTimeoutSeconds = 60;
    public const int DefaultTimeoutSeconds = 15;

    private static readonly HashSet<string> SensitiveKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "Password",
        "Pwd",
        "User Password",
        "ProxyPassword",
        "Proxy Password",
        "Access Token",
        "AccessToken",
        "SharedAccessKey",
        "AccountKey",
        "ClientSecret",
        "Client Secret",
        "User Secret",
    };

    private static readonly string[] NonSqlOleDbProviders =
    [
        "microsoft.ace.oledb",
        "microsoft.jet.oledb",
        "oraoledb",
        "msdaora",
        "ibmda400",
        "ibmdadb2",
        "pgoledb",
        "mysqlprov",
        "msdasql",
        "sybase",
    ];

    [GeneratedRegex(@"(?i)\b(password|pwd|user\s*password|proxy\s*password|access\s*token|sharedaccesskey|accountkey|client\s*secret|user\s*secret)\s*=\s*(?:\{(?:[^}]|\}\})*\}|""(?:[^""]|"""")*""|'(?:[^']|'')*'|[^;\r\n]*)")]
    private static partial Regex InlineSecretRegex();

    public static string SecretSlotOwnerId(string scope, string key, string? packageRelativePath = null)
    {
        var normalizedKey = key.Trim().ToLowerInvariant();
        if (string.Equals(scope, "package", StringComparison.OrdinalIgnoreCase))
        {
            var pkg = (packageRelativePath ?? string.Empty).Trim().Replace('\\', '/').ToLowerInvariant();
            return $"pkg:{pkg}:{normalizedKey}";
        }
        return $"proj:{normalizedKey}";
    }

    // Resolve the same canonical slot as Test Connection. A password entered this session
    // takes precedence over the unlocked file, including a separate DTS:Password element.
    public static string? ExecutionConnectionString(
        SsisStudioWorkspaceState state, string? sessionId, string? projectKey, ConnectionManagerDocument connection,
        string? connectionRelativePath, string? packageRelativePath)
    {
        if (!IsSqlServerConnection(connection.CreationName, connection.ConnectionString)) return null;
        var key = !string.IsNullOrWhiteSpace(connection.DtsId) ? connection.DtsId : connectionRelativePath ?? connection.ObjectName;
        var owner = SecretSlotOwnerId(packageRelativePath is null ? "project" : "package", key, packageRelativePath);
        var password = !string.IsNullOrWhiteSpace(sessionId) && !string.IsNullOrWhiteSpace(projectKey)
            && state.TryGetSecret(sessionId, projectKey, "connectionPassword", owner, "Password", out var staged)
            && !string.IsNullOrEmpty(staged)
                ? staged
                : ExtractPassword(connection.ConnectionString, connection.RawObjectData);
        return string.IsNullOrEmpty(password) ? null : MergePassword(connection.ConnectionString ?? string.Empty, password);
    }

    public static string? ExtractPassword(string? connectionString, XElement? rawObjectData = null)
    {
        if (!string.IsNullOrEmpty(connectionString))
        {
            foreach (var seg in ConnectionStringSanitizer.SplitSegments(connectionString))
            {
                if (!ConnectionStringSanitizer.TryParseSegment(seg, out var key, out var rawVal, out _)) continue;
                if (key.Equals("Password", StringComparison.OrdinalIgnoreCase) || key.Equals("Pwd", StringComparison.OrdinalIgnoreCase))
                {
                    var val = ConnectionStringSanitizer.UnquoteValue(rawVal);
                    if (!string.IsNullOrEmpty(val)) return val;
                }
            }
        }

        if (rawObjectData is not null)
        {
            foreach (var el in rawObjectData.Descendants())
            {
                if (!el.Name.LocalName.Equals("Password", StringComparison.OrdinalIgnoreCase) || string.IsNullOrEmpty(el.Value))
                    continue;
                // SSIS also uses a Password node for other encrypted keys such as AccessToken.
                var name = el.Attributes().FirstOrDefault(a => a.Name.LocalName.Equals("Name", StringComparison.OrdinalIgnoreCase))?.Value;
                if (name is null || name.Equals("Password", StringComparison.OrdinalIgnoreCase) || name.Equals("Pwd", StringComparison.OrdinalIgnoreCase))
                    return el.Value;
            }
        }

        return null;
    }

    public static List<string> ExtractAllSecrets(string? connectionString, string? explicitPassword = null)
    {
        var secrets = new List<string>();
        if (!string.IsNullOrWhiteSpace(explicitPassword)) secrets.Add(explicitPassword);
        if (!string.IsNullOrEmpty(connectionString))
        {
            foreach (var seg in ConnectionStringSanitizer.SplitSegments(connectionString))
            {
                if (!ConnectionStringSanitizer.TryParseSegment(seg, out var key, out var rawVal, out _)) continue;
                if (!SensitiveKeys.Contains(key) && !ConnectionStringSanitizer.IsSensitiveConnectionKey(key)) continue;
                var val = ConnectionStringSanitizer.UnquoteValue(rawVal);
                if (!string.IsNullOrEmpty(val)) secrets.Add(val);
            }
        }
        return secrets;
    }

    public static string MergePassword(string sanitizedConnectionString, string? password)
    {
        var clean = ConnectionStringSanitizer.StripSensitiveKeys(sanitizedConnectionString ?? string.Empty);
        if (string.IsNullOrEmpty(password)) return clean;
        var quoted = QuoteIfNeeded(password);
        if (string.IsNullOrWhiteSpace(clean)) return $"Password={quoted};";
        var prefix = clean.TrimEnd();
        return prefix.EndsWith(';') ? $"{prefix}Password={quoted};" : $"{prefix};Password={quoted};";
    }

    public static string ScrubDiagnostics(string? message, string? rawConnectionString = null, string? explicitPassword = null)
    {
        if (string.IsNullOrEmpty(message)) return string.Empty;
        var scrubbed = InlineSecretRegex().Replace(message, "$1=[REDACTED]");
        foreach (var secret in ExtractAllSecrets(rawConnectionString, explicitPassword))
        {
            if (secret.Length >= 3)
            {
                scrubbed = scrubbed.Replace(secret, "[REDACTED]", StringComparison.OrdinalIgnoreCase);
            }
            else if (secret.Length > 0)
            {
                // Short 1-2 char secrets: redact when delimited (quotes, =, whitespace/punctuation boundaries) without mangling normal words.
                var escaped = Regex.Escape(secret);
                scrubbed = Regex.Replace(
                    scrubbed,
                    $@"(?i)(?<=^|[\s='""(:;,]){escaped}(?=$|[\s'""\);,:])",
                    "[REDACTED]");
            }
        }
        if (scrubbed.Length > MaxDiagnosticChars)
            scrubbed = scrubbed[..(MaxDiagnosticChars - 3)] + "...";
        return scrubbed;
    }

    public static void StripSensitiveRawObjectData(ConnectionManagerDocument doc)
    {
        if (doc.RawObjectData is null) return;
        foreach (var el in doc.RawObjectData.Descendants().ToList())
        {
            if (el.Name.LocalName.Equals("Password", StringComparison.OrdinalIgnoreCase)
                || el.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase)
                || IsSensitiveMarked(el))
            {
                el.Remove();
            }
        }
    }

    // Only values actually present in the file count. The editor's HasPassword flag also
    // includes write-only session slots, which survive a DontSaveSensitive save.
    public static IEnumerable<string> PasswordsOnDisk(string relativePath, IEnumerable<ConnectionManagerDocument> connections)
    {
        static bool HoldsValue(XElement element) =>
            (ConnectionStringSanitizer.IsSensitivePropertyName(element.Name.LocalName) || IsSensitiveMarked(element))
                && element.Value.Length != 0
            || element.Attributes().Any(attr => !attr.IsNamespaceDeclaration && attr.Value.Length != 0
                && (attr.Name == SsisNamespaces.Dts + "ConnectionString"
                    ? ExtractAllSecrets(attr.Value).Count > 0 : ConnectionStringSanitizer.IsSensitivePropertyName(attr.Name.LocalName)));
        foreach (var doc in connections)
        {
            if (ExtractAllSecrets(doc.ConnectionString).Count > 0
                || doc.CreationName.Equals("HTTP", StringComparison.OrdinalIgnoreCase)
                    && doc.ConnectionString is { Length: > 0 } url && ConnectionStringSanitizer.StripSensitiveKeys(url).Length == 0
                || doc.RawObjectData?.DescendantsAndSelf().Any(HoldsValue) == true
                || doc.UnknownElements.Any(root => root.DescendantsAndSelf().Any(HoldsValue)))
                yield return $"{relativePath} — {doc.ObjectName}";
        }
    }

    public static void RequirePackagePasswordRemovalConfirmation(string root, string path, DtsxPackage package, string? confirmed)
    {
        if (package.ProtectionLevel is not (SsisProtectionLevel.DontSaveSensitive or SsisProtectionLevel.ServerStorage)) return;
        var relativePath = Path.GetRelativePath(root, path).Replace('\\', '/');
        RequirePasswordRemovalConfirmation(PasswordsOnDisk(relativePath, package.ConnectionManagers), confirmed);
    }

    public static void RequirePasswordRemovalConfirmation(IEnumerable<string> names, string? confirmed)
    {
        // Keep each name on its own line. Recheck the set after the dialog, under the same
        // file locks as the write, before consuming a draft slot or changing any files.
        var list = string.Join('\n', names.Select(name => name.Replace("\r", "\\r").Replace("\n", "\\n")));
        if (list.Length == 0 || string.Equals(list, confirmed, StringComparison.Ordinal)) return;
        throw new RequestException("SSIS_PASSWORD_REMOVAL", list);
    }

    public static bool HasSensitiveCredentials(ConnectionManagerDocument doc, bool hasSecretSlot)
    {
        if (hasSecretSlot) return true;
        if (!string.IsNullOrEmpty(doc.ConnectionString))
        {
            var stripped = ConnectionStringSanitizer.StripSensitiveKeys(doc.ConnectionString);
            if (!string.Equals(doc.ConnectionString, stripped, StringComparison.Ordinal)) return true;
        }
        if (doc.RawObjectData is not null)
        {
            foreach (var el in doc.RawObjectData.DescendantsAndSelf())
            {
                if (el.Name.LocalName.Equals("Password", StringComparison.OrdinalIgnoreCase)
                    || el.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase)
                    || IsSensitiveMarked(el))
                    return true;
            }
        }
        return false;
    }

    private static bool IsSensitiveMarked(XElement element) =>
        element.Attributes().Any(attr =>
            (attr.Name.LocalName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
             && (attr.Value == "1" || attr.Value.Equals("true", StringComparison.OrdinalIgnoreCase)))
            || (attr.Name.LocalName.Equals("state", StringComparison.OrdinalIgnoreCase)
                && attr.Value.Equals("encrypted", StringComparison.OrdinalIgnoreCase)));

    public static bool IsSqlServerConnection(string creationName, string? connectionString)
    {
        var upper = (creationName ?? string.Empty).Trim().ToUpperInvariant();
        if (upper == "OLEDB" || upper.StartsWith("OLEDB:", StringComparison.Ordinal))
        {
            var provider = ExtractKey(connectionString, "Provider")?.ToLowerInvariant();
            if (!string.IsNullOrEmpty(provider))
            {
                foreach (var nonSql in NonSqlOleDbProviders)
                {
                    if (provider.Contains(nonSql, StringComparison.Ordinal)) return false;
                }
            }
            return true;
        }

        if (upper == "ADO.NET" || upper.StartsWith("ADO.NET:", StringComparison.Ordinal))
        {
            return upper == "ADO.NET"
                || upper.Contains("SQLCLIENT", StringComparison.Ordinal)
                || upper.Contains("SQLCONNECTION", StringComparison.Ordinal);
        }

        return false;
    }

    /// <summary>Translates an SSIS OLE DB or ADO.NET SQL Server connection string into a clean Microsoft.Data.SqlClient connection string.</summary>
    public static string BuildSqlClientConnectionString(string rawConnectionString, string? password, int timeoutSeconds)
    {
        var builder = new SqlConnectionStringBuilder
        {
            Pooling = false,
            ConnectTimeout = Math.Clamp(timeoutSeconds, MinTimeoutSeconds, MaxTimeoutSeconds)
        };

        var hasServer = false;
        var isOleDb = !string.IsNullOrWhiteSpace(ExtractKey(rawConnectionString, "Provider"));
        var hasOleDbEncrypt = false;
        var hasOleDbTrust = false;
        foreach (var seg in ConnectionStringSanitizer.SplitSegments(rawConnectionString ?? string.Empty))
        {
            if (!ConnectionStringSanitizer.TryParseSegment(seg, out var key, out var rawVal, out _)) continue;
            var val = ConnectionStringSanitizer.UnquoteValue(rawVal);

            switch (key.ToLowerInvariant())
            {
                case "data source":
                case "server":
                case "addr":
                case "address":
                case "network address":
                    builder.DataSource = val;
                    hasServer = !string.IsNullOrWhiteSpace(val);
                    break;
                case "initial catalog":
                case "database":
                    if (!string.IsNullOrWhiteSpace(val)) builder.InitialCatalog = val;
                    break;
                case "integrated security":
                case "trusted_connection":
                    builder.IntegratedSecurity = ParseBool(val, fallback: false);
                    break;
                case "user id":
                case "uid":
                case "user":
                    if (!string.IsNullOrWhiteSpace(val)) builder.UserID = val;
                    break;
                case "password":
                case "pwd":
                    if (!string.IsNullOrEmpty(val)) builder.Password = val;
                    break;
                // Match the native SSIS and Local .NET choice when an old editor left both spellings.
                case "encrypt" when !hasOleDbEncrypt:
                case "use encryption for data":
                    hasOleDbEncrypt = isOleDb && key.Equals("Use Encryption for Data", StringComparison.OrdinalIgnoreCase);
                    builder.Encrypt = ParseEncrypt(val);
                    break;
                case "trustservercertificate" when !hasOleDbTrust:
                case "trust server certificate":
                    hasOleDbTrust = isOleDb && key.Equals("Trust Server Certificate", StringComparison.OrdinalIgnoreCase);
                    builder.TrustServerCertificate = ParseBool(val, fallback: false);
                    break;
                case "application name":
                case "app":
                    if (!string.IsNullOrWhiteSpace(val)) builder.ApplicationName = val;
                    break;
                case "multisubnetfailover":
                    builder.MultiSubnetFailover = ParseBool(val, fallback: false);
                    break;
                case "applicationintent":
                    if (Enum.TryParse<ApplicationIntent>(val, ignoreCase: true, out var intent))
                        builder.ApplicationIntent = intent;
                    break;
                case "connect timeout":
                case "connection timeout":
                case "timeout":
                    if (int.TryParse(val, out var parsedTimeout) && parsedTimeout >= MinTimeoutSeconds)
                        builder.ConnectTimeout = Math.Min(parsedTimeout, Math.Clamp(timeoutSeconds, MinTimeoutSeconds, MaxTimeoutSeconds));
                    break;
                // Ignore OLE DB-only keywords (Provider, Auto Translate, Persist Security Info, Use Procedure for Prepare, etc.).
            }
        }

        if (!hasServer)
            throw new RequestException("INVALID_PARAMS", "Connection string must specify a SQL Server Data Source / Server.");

        if (!builder.IntegratedSecurity && !string.IsNullOrEmpty(password))
            builder.Password = password;

        return builder.ConnectionString;
    }

    private static bool ParseBool(string val, bool fallback)
    {
        var low = val.Trim().ToLowerInvariant();
        if (low is "true" or "yes" or "1" or "sspi") return true;
        if (low is "false" or "no" or "0") return false;
        return fallback;
    }

    private static SqlConnectionEncryptOption ParseEncrypt(string val)
    {
        var low = val.Trim().ToLowerInvariant();
        return low switch
        {
            "strict" => SqlConnectionEncryptOption.Strict,
            "false" or "no" or "0" or "optional" => SqlConnectionEncryptOption.Optional,
            _ => SqlConnectionEncryptOption.Mandatory,
        };
    }

    private static string? ExtractKey(string? connectionString, string targetKey)
    {
        if (string.IsNullOrEmpty(connectionString)) return null;
        foreach (var seg in ConnectionStringSanitizer.SplitSegments(connectionString))
        {
            if (!ConnectionStringSanitizer.TryParseSegment(seg, out var key, out var rawVal, out _)) continue;
            if (key.Equals(targetKey, StringComparison.OrdinalIgnoreCase))
                return ConnectionStringSanitizer.UnquoteValue(rawVal);
        }
        return null;
    }

    private static string QuoteIfNeeded(string value) =>
        value.IndexOfAny([';', '=', '"', '\'', '{', '}']) >= 0 || value.AsSpan().Trim().Length != value.Length
            ? $"\"{value.Replace("\"", "\"\"", StringComparison.Ordinal)}\""
            : value;
}

internal static class SsisConnectionProjectIo
{
    private static readonly Encoding Utf8NoBom = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);

    public static (SsisProject Project, string CanonicalProjectDir, string ResolvedDtproj, string? ProjectPassword) LoadProject(
        SsisStudioWorkspaceState state,
        string sessionId,
        string rootPath,
        string projectPath,
        string projectKey)
    {
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(rootPath);
        var resolvedDtproj = SsisPathGuard.ResolveContainedPath(canonicalRoot, projectPath);
        if (!resolvedDtproj.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Project path must end with .dtproj.");

        var dtprojDoc = SsisXml.LoadFile(canonicalRoot, resolvedDtproj);
        var dtprojXml = SsisXml.WriteCanonical(dtprojDoc);
        var fallbackName = Path.GetFileNameWithoutExtension(resolvedDtproj);
        state.TryGetProjectPassword(sessionId, projectKey, out var cachedPassword);
        var password = string.IsNullOrEmpty(cachedPassword) ? null : cachedPassword;

        SsisProject project;
        if (SsisProjectInspector.HasEncryptedXml(dtprojDoc) && password is not null && state.PasswordCrypto is SsisPasswordCryptoProvider provider)
        {
            var decrypted = provider.DecryptDtprojXml(dtprojXml, password.AsSpan());
            project = SsisProjectSerializer.Parse(decrypted, fallbackName);
        }
        else
        {
            project = SsisProjectSerializer.Parse(dtprojXml, fallbackName);
        }

        if (SsisProjectInspector.RequiresPassword(project.ProtectionLevel) && password is null)
            throw new RequestException("PERMISSION_DENIED", "Unlock this encrypted SSIS project before viewing or editing connection managers.");

        var projectDir = Path.GetDirectoryName(resolvedDtproj)
            ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Project directory could not be resolved.");
        return (project, SsisPathGuard.CanonicalizeRoot(projectDir), resolvedDtproj, password);
    }

    public static bool CanEncryptOnDisk(SsisStudioWorkspaceState state, SsisProtectionLevel protectionLevel, string? projectPassword)
    {
        if (protectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new RequestException(
                "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"Saving connection managers into a {protectionLevel} file is not supported yet without DPAPI re-encryption. Change ProtectionLevel to DontSaveSensitive or EncryptSensitiveWithPassword first.");
        }
        if (!SsisProjectInspector.RequiresPassword(protectionLevel)) return false;
        if (string.IsNullOrEmpty(projectPassword) || state.PasswordCrypto is not SsisPasswordCryptoProvider)
            throw new RequestException("PERMISSION_DENIED", "Unlock this encrypted SSIS project before saving connection managers.");
        return true;
    }

    public static void SaveProject(SsisStudioWorkspaceState state, SsisProject project, string resolvedDtproj, string? projectPassword)
        => WriteFileAtomic(resolvedDtproj, PrepareProject(state, project, resolvedDtproj, projectPassword).Xml);

    public static (string Path, string Xml) PrepareProject(SsisStudioWorkspaceState state, SsisProject project, string resolvedDtproj, string? projectPassword)
    {
        var encryptOnDisk = CanEncryptOnDisk(state, project.ProtectionLevel, projectPassword);
        var xml = SsisProjectSerializer.Write(project);
        if (encryptOnDisk && state.PasswordCrypto is SsisPasswordCryptoProvider provider)
        {
            xml = provider.EncryptDtprojXml(xml, projectPassword!.AsSpan(), project.ProtectionLevel);
        }
        return (resolvedDtproj, xml);
    }

    public static ConnectionManagerDocument LoadConmgr(
        SsisStudioWorkspaceState state,
        string canonicalProjectDir,
        string relativePath,
        string? projectPassword,
        bool canonicalizeRegularSegments = true)
    {
        var safeRel = SsisPathGuard.NormalizeRelativeSsisPath(relativePath);
        var resolved = SsisPathGuard.ResolveContainedFromCanonicalRoot(
            canonicalProjectDir,
            safeRel,
            canonicalizeRegularSegments: canonicalizeRegularSegments);
        var xmlDoc = SsisXml.LoadFileFromCanonicalRoot(
            canonicalProjectDir,
            resolved,
            canonicalizeRegularSegments: canonicalizeRegularSegments);
        if (SsisProjectInspector.HasEncryptedXml(xmlDoc))
        {
            if (string.IsNullOrEmpty(projectPassword) || state.PasswordCrypto is not SsisPasswordCryptoProvider provider)
                throw new RequestException("PERMISSION_DENIED", "Unlock this encrypted SSIS project before viewing or editing connection managers.");
            var xml = SsisXml.WriteCanonical(xmlDoc);
            xml = provider.DecryptConnectionManagerXml(xml, projectPassword.AsSpan());
            return ConnectionManagerSerializer.Parse(xml);
        }
        SsisCiphertext.RequireReadable(xmlDoc, safeRel);
        return ConnectionManagerSerializer.Parse(xmlDoc);
    }

    public static (string Path, string Xml) PrepareConmgr(
        SsisStudioWorkspaceState state,
        string canonicalProjectDir,
        string relativePath,
        ConnectionManagerDocument doc,
        SsisProtectionLevel protectionLevel,
        string? projectPassword)
    {
        var safeRel = SsisPathGuard.NormalizeRelativeSsisPath(relativePath);
        var resolved = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, safeRel);
        var encryptOnDisk = CanEncryptOnDisk(state, protectionLevel, projectPassword);
        // A new connection manager can take the name of a file that the project does not list.
        if (File.Exists(resolved) && SsisXml.LoadFile(canonicalProjectDir, resolved) is var existing && !SsisProjectInspector.HasEncryptedXml(existing))
            SsisCiphertext.RequireReadable(existing, safeRel);
        var xml = ConnectionManagerSerializer.Write(doc, stripSensitive: !encryptOnDisk);
        if (encryptOnDisk && state.PasswordCrypto is SsisPasswordCryptoProvider provider)
        {
            xml = provider.EncryptConnectionManagerXml(xml, projectPassword!.AsSpan(), protectionLevel);
        }
        return (resolved, xml);
    }

    public static (DtsxPackage Package, string ResolvedPath) LoadPackage(
        SsisStudioWorkspaceState state,
        string canonicalDir,
        string relativeOrAbsolutePath,
        string? projectPassword)
    {
        var resolved = SsisPathGuard.ResolveContainedPath(canonicalDir, relativeOrAbsolutePath);
        var xmlDoc = SsisXml.LoadFile(canonicalDir, resolved);
        var xml = SsisXml.WriteCanonical(xmlDoc);
        if (SsisProjectInspector.HasEncryptedXml(xmlDoc))
        {
            if (string.IsNullOrEmpty(projectPassword))
                throw new RequestException("PERMISSION_DENIED", "Unlock this encrypted SSIS package before viewing or editing connection managers.");
            xml = state.PasswordCrypto.DecryptPackageXml(xml, projectPassword.AsSpan());
        }
        else
        {
            SsisCiphertext.RequireReadable(xmlDoc, Path.GetFileName(resolved));
        }
        return (DtsxSerializer.Parse(xml), resolved);
    }

    public static void SavePackage(
        SsisStudioWorkspaceState state, string path, DtsxPackage package, SsisProtectionLevel protectionLevel, string? password)
        => WriteFileAtomic(path, PreparePackage(state, path, package, protectionLevel, password).Xml);

    public static (string Path, string Xml) PreparePackage(
        SsisStudioWorkspaceState state,
        string resolvedPackagePath,
        DtsxPackage package,
        SsisProtectionLevel protectionLevel,
        string? projectPassword)
    {
        var encryptOnDisk = CanEncryptOnDisk(state, protectionLevel, projectPassword);
        var saveMode = package.RawDesignTimeProperties is not null ? DtsxSaveMode.MixedTeam : DtsxSaveMode.CleanGit;
        var xml = DtsxSerializer.Write(package, saveMode, stripSensitive: !encryptOnDisk);
        if (encryptOnDisk)
        {
            xml = state.PasswordCrypto.EncryptPackageXml(xml, projectPassword!.AsSpan(), protectionLevel);
        }
        return (resolvedPackagePath, xml);
    }

    public static IEnumerable<(string RelativePath, string Path, DtsxPackage Package)> ProjectPackages(
        SsisStudioWorkspaceState state, SsisProject project, string canonicalProjectDir, string? password,
        CancellationToken token, string? except = null)
    {
        if (project.Packages.Count > SsisStudioLimits.MaxPackagesPerProject)
            throw new RequestException("TOO_LARGE", "This project has too many packages to check all connection references.");
        var seen = new HashSet<string>(SsisProjectProtectionCascade.PathComparer);
        if (except is not null) seen.Add(except);
        foreach (var entry in project.Packages)
        {
            token.ThrowIfCancellationRequested();
            var relativePath = SsisPathGuard.NormalizeRelativeSsisPath(entry.RelativePath);
            var path = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, relativePath);
            if (!path.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
                throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");
            if (seen.Add(path))
                yield return (relativePath, path, LoadPackage(state, canonicalProjectDir, path, password).Package);
        }
    }

    public static SsisStudioConnectionDetailDto ToRedactedDto(
        SsisStudioWorkspaceState state,
        string sessionId,
        string projectKey,
        string scope,
        ConnectionManagerDocument doc,
        string? relativePath = null,
        string? packageRelativePath = null,
        string? fileSha256 = null)
    {
        var key = !string.IsNullOrWhiteSpace(doc.DtsId) ? doc.DtsId : (relativePath ?? doc.ObjectName);
        var ownerId = SsisConnectionSecretHelper.SecretSlotOwnerId(scope, key, packageRelativePath);
        var hasSecretSlot = state.HasSecret(sessionId, projectKey, "connectionPassword", ownerId, "Password");
        var sanitized = ConnectionStringSanitizer.StripSensitiveKeys(doc.ConnectionString ?? string.Empty);
        var hasPassword = SsisConnectionSecretHelper.HasSensitiveCredentials(doc, hasSecretSlot);
        var expressions = doc.PropertyExpressions
            .Take(SsisConnectionSecretHelper.MaxExpressionsPerConnection)
            .Select(e => new SsisStudioPropertyExpressionDto(e.Name, e.Expression))
            .ToList();

        return new SsisStudioConnectionDetailDto(
            Scope: scope,
            PackageRelativePath: packageRelativePath,
            DtsId: doc.DtsId,
            Name: doc.ObjectName,
            CreationName: string.IsNullOrWhiteSpace(doc.CreationName) ? "OLEDB" : doc.CreationName,
            Description: doc.Description,
            DelayValidation: doc.DelayValidation,
            RetainSameConnection: doc.RetainSameConnection,
            SanitizedConnectionString: sanitized,
            HasPassword: hasPassword,
            SecretSlotOwnerId: ownerId,
            PropertyExpressions: expressions,
            RelativePath: relativePath,
            FileSha256: fileSha256,
            HttpServerUserName: doc.HttpServerUserName);
    }

    public static void ValidateExpressions(IReadOnlyList<SsisStudioPropertyExpressionDto>? expressions)
    {
        if (expressions is null) return;
        if (expressions.Count > SsisConnectionSecretHelper.MaxExpressionsPerConnection)
            throw new RequestException("INVALID_PARAMS", $"At most {SsisConnectionSecretHelper.MaxExpressionsPerConnection} property expressions are allowed.");
        foreach (var expr in expressions)
        {
            SsisStudioLimits.RequireBounded(expr.Name, "propertyExpression.name", SsisConnectionSecretHelper.MaxExpressionNameChars);
            SsisStudioLimits.RequireBounded(expr.Expression, "propertyExpression.expression", SsisConnectionSecretHelper.MaxExpressionChars, allowEmpty: true);
        }
    }

    public static void WriteFileAtomic(string path, string content) =>
        SsisAtomicFile.WriteUtf8Atomic(path, content);
}

/// <summary>
/// Workspace-Trust-gated SSIS Studio Connection Test service:
/// tests SQL Server connections cross-platform via <see cref="SqlConnection"/> (with strict credential scrubbing
/// and <see cref="Providers"/> SQL-Server-only parity for <c>connectionId</c>) and signals non-SQL providers
/// for delegation to Windows <c>Varia.SsisHost</c> without returning plaintext secrets over stdout.
/// </summary>
internal sealed class SsisConnectionTestService
{
    private readonly SsisStudioWorkspaceState state;
    private readonly Func<string, int, CancellationToken, Task<SqlConnectionProbeResult>> sqlProbe;
    private readonly Func<string, CancellationToken, Task<SqlConnectionProbeResult>>? existingConnectionProbe;

    public SsisConnectionTestService(
        SsisStudioWorkspaceState state,
        Func<string, int, CancellationToken, Task<SqlConnectionProbeResult>>? sqlProbe = null,
        Func<string, CancellationToken, Task<SqlConnectionProbeResult>>? existingConnectionProbe = null)
    {
        this.state = state;
        this.sqlProbe = sqlProbe ?? DefaultSqlProbeAsync;
        this.existingConnectionProbe = existingConnectionProbe;
    }

    public async Task<SsisStudioTestConnectionResult> TestConnectionAsync(SsisStudioTestConnectionArgs args, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();

        // Defense-in-depth Workspace Trust enforcement in backend (mirrors Main process Trust gate).
        if (!args.Trusted)
        {
            throw new RequestException("SSIS_UNTRUSTED_WORKSPACE", "Test Connection is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.");
        }

        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        var timeoutSeconds = args.TimeoutSeconds is int t
            ? (t >= SsisConnectionSecretHelper.MinTimeoutSeconds && t <= SsisConnectionSecretHelper.MaxTimeoutSeconds
                ? t
                : throw new RequestException("INVALID_PARAMS", $"timeoutSeconds must be between {SsisConnectionSecretHelper.MinTimeoutSeconds} and {SsisConnectionSecretHelper.MaxTimeoutSeconds}."))
            : SsisConnectionSecretHelper.DefaultTimeoutSeconds;

        var sw = Stopwatch.StartNew();

        // Optional live Varia SQL Server connection handle (SqlService.CheckProvider already enforced Providers.SqlServer parity).
        if (!string.IsNullOrWhiteSpace(args.ConnectionId))
        {
            SsisStudioLimits.RequireBounded(args.ConnectionId, nameof(args.ConnectionId), SsisStudioLimits.MaxNameChars);
            if (existingConnectionProbe is null)
                throw new RequestException("NOT_CONNECTED", "SQL Server connection probe is unavailable.");
            try
            {
                var probed = await existingConnectionProbe(args.ConnectionId, token).ConfigureAwait(false);
                return new SsisStudioTestConnectionResult(
                    Ok: true,
                    Status: "succeeded",
                    Engine: "sqlclient",
                    ElapsedMs: sw.ElapsedMilliseconds,
                    Message: $"SQL Server connection succeeded ({probed.DataSource}).",
                    Details: $"SQL Server {probed.ServerVersion} · Database: {probed.Database}");
            }
            catch (RequestException)
            {
                throw;
            }
            catch (Exception ex)
            {
                return new SsisStudioTestConnectionResult(
                    Ok: false,
                    Status: "failed",
                    Engine: "sqlclient",
                    ElapsedMs: sw.ElapsedMilliseconds,
                    Message: "SQL Server connection test failed.",
                    Details: SsisConnectionSecretHelper.ScrubDiagnostics(ex.Message),
                    Code: ex is SqlException ? "SQL_ERROR" : "CONNECTION_FAILED");
            }
        }

        string creationName;
        string rawConnStr;
        string? resolvedPassword = null;
        string? secretOwnerId = null;
        var passwordFromDiskOnly = false;

        if (args.Draft is not null)
        {
            SsisStudioLimits.RequireBounded(args.Draft.CreationName, "draft.creationName", SsisConnectionSecretHelper.MaxCreationNameChars);
            SsisStudioLimits.RequireBounded(args.Draft.ConnectionString, "draft.connectionString", SsisConnectionSecretHelper.MaxConnectionStringChars, allowEmpty: true);
            creationName = args.Draft.CreationName.Trim();
            rawConnStr = ConnectionStringSanitizer.StripSensitiveKeys(args.Draft.ConnectionString);
            secretOwnerId = args.Draft.SecretSlotOwnerId;

            if (args.Draft.ClearPassword != true)
            {
                if (!string.IsNullOrWhiteSpace(secretOwnerId)
                    && state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", secretOwnerId, "Password", out var staged)
                    && !string.IsNullOrEmpty(staged))
                {
                    resolvedPassword = staged;
                }
                else if (!string.IsNullOrWhiteSpace(args.DtsId) || !string.IsNullOrWhiteSpace(args.RelativePath))
                {
                    // Preserve existing session or disk password for an unmodified password field while testing edited fields.
                    var existing = TryLoadStoredConnection(args);
                    if (existing is not null)
                    {
                        var existingKey = !string.IsNullOrWhiteSpace(existing.DtsId) ? existing.DtsId : (args.RelativePath ?? existing.ObjectName);
                        var canonicalOwner = SsisConnectionSecretHelper.SecretSlotOwnerId(args.Scope, existingKey, args.PackageRelativePath);
                        if (state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", canonicalOwner, "Password", out var liveStaged)
                            && !string.IsNullOrEmpty(liveStaged))
                        {
                            resolvedPassword = liveStaged;
                            secretOwnerId = canonicalOwner;
                        }
                        else
                        {
                            resolvedPassword = SsisConnectionSecretHelper.ExtractPassword(existing.ConnectionString, existing.RawObjectData);
                            passwordFromDiskOnly = !string.IsNullOrEmpty(resolvedPassword);
                            secretOwnerId = canonicalOwner;
                        }
                    }
                }
            }
        }
        else
        {
            var stored = TryLoadStoredConnection(args)
                ?? throw new RequestException("NOT_FOUND", "Connection manager could not be found.");
            creationName = string.IsNullOrWhiteSpace(stored.CreationName) ? "OLEDB" : stored.CreationName;
            rawConnStr = stored.ConnectionString ?? string.Empty;
            var key = !string.IsNullOrWhiteSpace(stored.DtsId) ? stored.DtsId : (args.RelativePath ?? stored.ObjectName);
            secretOwnerId = SsisConnectionSecretHelper.SecretSlotOwnerId(args.Scope, key, args.PackageRelativePath);
            if (state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", secretOwnerId, "Password", out var staged)
                && !string.IsNullOrEmpty(staged))
            {
                resolvedPassword = staged;
            }
            else
            {
                resolvedPassword = SsisConnectionSecretHelper.ExtractPassword(stored.ConnectionString, stored.RawObjectData);
                passwordFromDiskOnly = !string.IsNullOrEmpty(resolvedPassword);
            }
        }

        if (!SsisConnectionSecretHelper.IsSqlServerConnection(creationName, rawConnStr))
        {
            // Non-SQL providers (non-SQL OLE DB, Flat File, Excel, HTTP, SMTP, File, custom) delegate to Windows Varia.SsisHost.
            // Never return raw passwords over backend stdout; Main injects any session-staged password into the sensitive SsisHost frame.
            var sanitized = ConnectionStringSanitizer.StripSensitiveKeys(rawConnStr);
            return new SsisStudioTestConnectionResult(
                Ok: false,
                Status: "requires_host",
                Engine: "ssishost",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "Non-SQL connection manager requires Varia.SsisHost on Windows.",
                HostCreationName: creationName,
                HostSanitizedConnectionString: sanitized,
                HostSecretSlotOwnerId: secretOwnerId,
                HostRequiresSessionPassword: passwordFromDiskOnly ? true : null);
        }

        string sqlClientConnStr;
        try
        {
            sqlClientConnStr = SsisConnectionSecretHelper.BuildSqlClientConnectionString(rawConnStr, resolvedPassword, timeoutSeconds);
        }
        catch (RequestException ex)
        {
            return new SsisStudioTestConnectionResult(
                Ok: false,
                Status: "failed",
                Engine: "sqlclient",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: SsisConnectionSecretHelper.ScrubDiagnostics(ex.Message, rawConnStr, resolvedPassword),
                Code: ex.Code);
        }
        catch (ArgumentException ex)
        {
            return new SsisStudioTestConnectionResult(
                Ok: false,
                Status: "failed",
                Engine: "sqlclient",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "Invalid SQL Server connection string.",
                Details: SsisConnectionSecretHelper.ScrubDiagnostics(ex.Message, rawConnStr, resolvedPassword),
                Code: "INVALID_CONNECTION");
        }

        try
        {
            var probed = await sqlProbe(sqlClientConnStr, timeoutSeconds, token).ConfigureAwait(false);
            var dbText = string.IsNullOrWhiteSpace(probed.Database) ? "default" : probed.Database;
            return new SsisStudioTestConnectionResult(
                Ok: true,
                Status: "succeeded",
                Engine: "sqlclient",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: $"Connected to SQL Server ({probed.DataSource}).",
                Details: $"SQL Server {probed.ServerVersion} · Database: {dbText}");
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            return new SsisStudioTestConnectionResult(
                Ok: false,
                Status: "failed",
                Engine: "sqlclient",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "SQL Server connection test failed.",
                Details: SsisConnectionSecretHelper.ScrubDiagnostics(ex.Message, sqlClientConnStr, resolvedPassword),
                Code: ex is SqlException ? "SQL_ERROR" : "CONNECTION_FAILED");
        }
    }

    private ConnectionManagerDocument? TryLoadStoredConnection(SsisStudioTestConnectionArgs args)
    {
        if (args.IsStandalone == true)
        {
            var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
            state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var pw);
            var (pkg, _) = SsisConnectionProjectIo.LoadPackage(state, canonicalRoot, args.ProjectPath, string.IsNullOrEmpty(pw) ? null : pw);
            return FindInPackage(pkg, args.DtsId);
        }

        var (project, canonicalProjectDir, _, password) = SsisConnectionProjectIo.LoadProject(
            state, args.SolutionSessionId, args.RootPath, args.ProjectPath, args.ProjectKey);

        if (string.Equals(args.Scope, "package", StringComparison.OrdinalIgnoreCase))
        {
            if (string.IsNullOrWhiteSpace(args.PackageRelativePath)) return null;
            var (pkg, _) = SsisConnectionProjectIo.LoadPackage(state, canonicalProjectDir, args.PackageRelativePath, password);
            return FindInPackage(pkg, args.DtsId);
        }

        var entry = project.ConnectionManagers.FirstOrDefault(c =>
            (!string.IsNullOrWhiteSpace(args.RelativePath) && SsisPathGuard.NormalizeRelativeSsisPath(c.RelativePath).Equals(SsisPathGuard.NormalizeRelativeSsisPath(args.RelativePath), StringComparison.OrdinalIgnoreCase))
            || (!string.IsNullOrWhiteSpace(args.DtsId) && string.Equals(c.DtsId, args.DtsId, StringComparison.OrdinalIgnoreCase)));
        if (entry is null) return null;
        return SsisConnectionProjectIo.LoadConmgr(state, canonicalProjectDir, entry.RelativePath, password);
    }

    private static ConnectionManagerDocument? FindInPackage(DtsxPackage pkg, string? dtsIdOrName)
    {
        if (string.IsNullOrWhiteSpace(dtsIdOrName)) return null;
        return pkg.ConnectionManagers.FirstOrDefault(c =>
            string.Equals(c.DtsId, dtsIdOrName, StringComparison.OrdinalIgnoreCase)
            || string.Equals(c.ObjectName, dtsIdOrName, StringComparison.OrdinalIgnoreCase));
    }

    private static async Task<SqlConnectionProbeResult> DefaultSqlProbeAsync(string sqlClientConnStr, int timeoutSeconds, CancellationToken token)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(token);
        cts.CancelAfter(TimeSpan.FromSeconds(Math.Clamp(timeoutSeconds, SsisConnectionSecretHelper.MinTimeoutSeconds, SsisConnectionSecretHelper.MaxTimeoutSeconds)));
        await using var conn = new SqlConnection(sqlClientConnStr);
        await conn.OpenAsync(cts.Token).ConfigureAwait(false);
        return new SqlConnectionProbeResult(conn.ServerVersion, conn.DataSource, conn.Database);
    }
}

internal sealed class ListConnectionsHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.listConnections";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioListConnectionsArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        var items = new List<SsisStudioConnectionDetailDto>();

        if (args.IsStandalone == true)
        {
            var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
            state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var pw);
            var activePassword = string.IsNullOrEmpty(pw) ? null : pw;
            var resolvedPkg = SsisPathGuard.ResolveContainedFromCanonicalRoot(canonicalRoot, args.ProjectPath);
            var pkgRel = Path.GetRelativePath(canonicalRoot, resolvedPkg).Replace('\\', '/');
            var fileSha256 = SsisFileRevisions.HashFile(resolvedPkg);
            var conns = LoadPackageConnectionsStreaming(state, canonicalRoot, resolvedPkg, activePassword, token);
            foreach (var cm in conns.Take(SsisStudioLimits.MaxConnectionsPerProject))
            {
                items.Add(SsisConnectionProjectIo.ToRedactedDto(state, args.SolutionSessionId, args.ProjectKey, "package", cm, packageRelativePath: pkgRel, fileSha256: fileSha256));
            }
            return Task.FromResult<object>(new SsisStudioListConnectionsResult(items));
        }

        var (project, canonicalProjectDir, _, password) = SsisConnectionProjectIo.LoadProject(
            state, args.SolutionSessionId, args.RootPath, args.ProjectPath, args.ProjectKey);

        foreach (var entry in project.ConnectionManagers.Take(SsisStudioLimits.MaxConnectionsPerProject))
        {
            token.ThrowIfCancellationRequested();
            var rel = SsisPathGuard.NormalizeRelativeSsisPath(entry.RelativePath);
            var resolved = SsisPathGuard.ResolveContainedFromCanonicalRoot(canonicalProjectDir, rel, canonicalizeRegularSegments: false);
            if (!File.Exists(resolved)) continue;
            var fileSha256 = SsisFileRevisions.HashFile(resolved);
            ConnectionManagerDocument doc;
            try
            {
                doc = SsisConnectionProjectIo.LoadConmgr(state, canonicalProjectDir, rel, password, canonicalizeRegularSegments: false);
            }
            catch (SsisCoreException error) when (error.Code == SsisCryptoErrorCodes.UnsupportedProtectionLevel)
            {
                // One that cannot be decrypted must not hide the others.
                doc = new ConnectionManagerDocument { CreationName = string.Empty, ObjectName = Path.GetFileNameWithoutExtension(rel) };
            }
            items.Add(SsisConnectionProjectIo.ToRedactedDto(state, args.SolutionSessionId, args.ProjectKey, "project", doc, relativePath: rel, fileSha256: fileSha256));
        }

        var pkgEntries = project.Packages.Take(SsisStudioLimits.MaxPackagesPerProject).ToArray();
        if (pkgEntries.Length > 0)
        {
            var perPackage = new List<SsisStudioConnectionDetailDto>?[pkgEntries.Length];
            var parallelOptions = new ParallelOptions
            {
                MaxDegreeOfParallelism = Math.Min(8, Math.Max(1, Environment.ProcessorCount)),
                CancellationToken = token
            };

            try
            {
                Parallel.For(0, pkgEntries.Length, parallelOptions, i =>
                {
                    var pkgEntry = pkgEntries[i];
                    var pkgRel = SsisPathGuard.NormalizeRelativeSsisPath(pkgEntry.RelativePath);
                    var resolvedPkg = SsisPathGuard.ResolveContainedFromCanonicalRoot(canonicalProjectDir, pkgRel, canonicalizeRegularSegments: false);
                    if (!File.Exists(resolvedPkg)) return;

                    var fileSha256 = SsisFileRevisions.HashFile(resolvedPkg);
                    var conns = LoadPackageConnectionsStreaming(state, canonicalProjectDir, resolvedPkg, password, token);
                    if (conns.Count == 0) return;

                    var list = new List<SsisStudioConnectionDetailDto>(Math.Min(conns.Count, SsisStudioLimits.MaxConnectionsPerProject));
                    foreach (var cm in conns.Take(SsisStudioLimits.MaxConnectionsPerProject))
                    {
                        list.Add(SsisConnectionProjectIo.ToRedactedDto(state, args.SolutionSessionId, args.ProjectKey, "package", cm, packageRelativePath: pkgRel, fileSha256: fileSha256));
                    }
                    perPackage[i] = list;
                });
            }
            catch (AggregateException ex)
            {
                token.ThrowIfCancellationRequested();
                var flat = ex.Flatten().InnerExceptions;
                var primary = flat.FirstOrDefault(e => e is RequestException or SsisCoreException or OperationCanceledException) ?? flat[0];
                ExceptionDispatchInfo.Capture(primary).Throw();
            }

            foreach (var list in perPackage)
            {
                if (list is not null) items.AddRange(list);
            }
        }

        return Task.FromResult<object>(new SsisStudioListConnectionsResult(items));
    }

    private static IReadOnlyList<ConnectionManagerDocument> LoadPackageConnectionsStreaming(
        SsisStudioWorkspaceState state,
        string canonicalDir,
        string resolvedPkg,
        string? password,
        CancellationToken token)
    {
        var scanOptions = new DtsxHeaderScanOptions(
            ExtractConnections: true,
            MaxConnections: SsisStudioLimits.MaxConnectionsPerProject,
            ScanNestedEncryption: string.IsNullOrEmpty(password),
            Password: password,
            Crypto: state.PasswordCrypto);

        var header = DtsxHeaderScanner.ScanResolvedFile(resolvedPkg, scanOptions, token);

        if (header.IsRootEncrypted || header.HasEncryptedConnectionManager || (string.IsNullOrEmpty(password) && header.HasEncryptedXml))
        {
            if (string.IsNullOrEmpty(password))
            {
                throw new RequestException("PERMISSION_DENIED", "Unlock this encrypted SSIS package before viewing or editing connection managers.");
            }

            if (header.IsRootEncrypted || header.NeedsFullPackageDecryptForConnections)
            {
                var pkgDoc = SsisXml.LoadFileFromCanonicalRoot(canonicalDir, resolvedPkg, canonicalizeRegularSegments: false);
                var pkgXml = SsisXml.WriteCanonical(pkgDoc);
                var decryptedXml = state.PasswordCrypto.DecryptPackageXml(pkgXml, password.AsSpan());
                var decryptedHeader = DtsxHeaderScanner.ScanXml(
                    decryptedXml,
                    new DtsxHeaderScanOptions(
                        ExtractConnections: true,
                        MaxConnections: SsisStudioLimits.MaxConnectionsPerProject,
                        ScanNestedEncryption: false),
                    token);
                return decryptedHeader.ConnectionManagers;
            }
        }

        return header.ConnectionManagers;
    }
}

internal sealed class SaveConnectionHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.saveConnection";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioSaveConnectionArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.Name, nameof(args.Name), 128);
        SsisStudioLimits.RequireBounded(args.CreationName, nameof(args.CreationName), SsisConnectionSecretHelper.MaxCreationNameChars);
        SsisStudioLimits.RequireBounded(args.ConnectionString, nameof(args.ConnectionString), SsisConnectionSecretHelper.MaxConnectionStringChars, allowEmpty: true);
        if (args.Description is not null)
            SsisStudioLimits.RequireBounded(args.Description, nameof(args.Description), SsisConnectionSecretHelper.MaxDescriptionChars, allowEmpty: true);
        SsisConnectionProjectIo.ValidateExpressions(args.PropertyExpressions);

        var scope = args.Scope.Trim().ToLowerInvariant();
        if (scope is not ("project" or "package"))
            throw new RequestException("INVALID_PARAMS", "scope must be 'project' or 'package'.");

        var safeName = SsisPathGuard.NormalizeRelativeSsisPath(args.Name.Trim());
        if (safeName.Contains('/'))
            throw new RequestException("INVALID_PARAMS", "Connection manager name must be a single name without path separators.");

        if (args.HttpServerUserName is not null)
            SsisStudioLimits.RequireBounded(args.HttpServerUserName, nameof(args.HttpServerUserName), 512, allowEmpty: true);
        // Always strip sensitive keys from the incoming connection string; passwords enter strictly via write-only setSecret.
        var sanitizedIncoming = ConnectionStringSanitizer.StripSensitiveKeys(args.ConnectionString);

        if (args.IsStandalone == true)
        {
            if (scope != "package")
                throw new RequestException("INVALID_PARAMS", "Standalone packages only support package-scoped connection managers.");
            var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
            var preResolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath);
            using var pkgLock = await state.AcquireFileLockAsync(preResolvedPkg, token).ConfigureAwait(false);
            PackageFileGuard.RequireUnchanged(preResolvedPkg, args.BaseSha256);
            state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var pw);
            var password = string.IsNullOrEmpty(pw) ? null : pw;
            var (pkg, resolvedPkg) = SsisConnectionProjectIo.LoadPackage(state, canonicalRoot, args.ProjectPath, password);
            var pkgRel = Path.GetRelativePath(canonicalRoot, resolvedPkg).Replace('\\', '/');
            var encryptPkgOnDisk = SsisConnectionProjectIo.CanEncryptOnDisk(state, pkg.ProtectionLevel, password);
            var saved = UpsertPackageConnection(pkg, args, safeName, sanitizedIncoming, pkgRel, encryptPkgOnDisk, out var rebound);
            SsisConnectionProjectIo.SavePackage(state, resolvedPkg, pkg, pkg.ProtectionLevel, password);
            if (rebound) SsisFileRevisions.RequireReload(resolvedPkg);
            var dto = SsisConnectionProjectIo.ToRedactedDto(state, args.SolutionSessionId, args.ProjectKey, "package", saved, packageRelativePath: pkgRel, fileSha256: SsisFileRevisions.HashFile(resolvedPkg));
            return new SsisStudioSaveConnectionResult(dto);
        }

        var canonicalRootProj = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var preResolvedDtproj = SsisPathGuard.ResolveContainedPath(canonicalRootProj, args.ProjectPath);
        var preProjectDir = SsisPathGuard.CanonicalizeRoot(Path.GetDirectoryName(preResolvedDtproj)
            ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Project directory could not be resolved."));

        if (scope == "package")
        {
            if (string.IsNullOrWhiteSpace(args.PackageRelativePath))
                throw new RequestException("INVALID_PARAMS", "packageRelativePath is required for package-scoped connection managers.");
            var pkgRel = SsisPathGuard.NormalizeRelativeSsisPath(args.PackageRelativePath);
            var preResolvedPkg = SsisPathGuard.ResolveContainedPath(preProjectDir, pkgRel);
            using var fileLock = await state.AcquireFileLocksAsync([preResolvedDtproj, preResolvedPkg], token).ConfigureAwait(false);
            PackageFileGuard.RequireUnchanged(preResolvedPkg, args.BaseSha256);
            var (_, canonicalProjectDir, _, projectPassword) = SsisConnectionProjectIo.LoadProject(
                state, args.SolutionSessionId, args.RootPath, args.ProjectPath, args.ProjectKey);
            var (pkg, resolvedPkg) = SsisConnectionProjectIo.LoadPackage(state, canonicalProjectDir, pkgRel, projectPassword);
            var encryptPkgOnDisk = SsisConnectionProjectIo.CanEncryptOnDisk(state, pkg.ProtectionLevel, projectPassword);
            var saved = UpsertPackageConnection(pkg, args, safeName, sanitizedIncoming, pkgRel, encryptPkgOnDisk, out var rebound);
            SsisConnectionProjectIo.SavePackage(state, resolvedPkg, pkg, pkg.ProtectionLevel, projectPassword);
            if (rebound) SsisFileRevisions.RequireReload(resolvedPkg);
            var dto = SsisConnectionProjectIo.ToRedactedDto(state, args.SolutionSessionId, args.ProjectKey, "package", saved, packageRelativePath: pkgRel, fileSha256: SsisFileRevisions.HashFile(resolvedPkg));
            return new SsisStudioSaveConnectionResult(dto);
        }

        // Project-scoped (.conmgr + .dtproj entry)
        var targetRel = safeName.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase) ? safeName : $"{safeName}.conmgr";
        var targetConmgrPath = SsisPathGuard.ResolveContainedPath(preProjectDir, targetRel);
        string? origConmgrPath = null;
        if (!string.IsNullOrWhiteSpace(args.OriginalRelativePath))
        {
            var origRel = SsisPathGuard.NormalizeRelativeSsisPath(args.OriginalRelativePath);
            origConmgrPath = SsisPathGuard.ResolveContainedPath(preProjectDir, origRel);
        }
        var resolvedDtproj = preResolvedDtproj;
        var (projLock, project, canonicalProjectDir2, projectPassword2, _, locked) =
            await SsisProjectProtectionCascade.AcquireProjectWriteLocksAsync(
                state, args.SolutionSessionId, args.RootPath, args.ProjectPath, args.ProjectKey,
                resolvedDtproj, preProjectDir, paramsPath: null,
                includeMembers: origConmgrPath is not null || !string.IsNullOrWhiteSpace(args.OriginalDtsId),
                token, additionalPaths: [targetConmgrPath, origConmgrPath]).ConfigureAwait(false);
        using var projectLease = projLock;
        if (locked) throw new RequestException("PERMISSION_DENIED", "Unlock the SSIS project before editing connection managers.");
        SsisProjectProtectionCascade.RequireReadableManifest(project, resolvedDtproj);
        if (origConmgrPath is not null) PackageFileGuard.RequireUnchanged(origConmgrPath, args.BaseSha256);

        var objectName = safeName.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase) ? safeName[..^7] : safeName;
        var existingEntry = project.ConnectionManagers.FirstOrDefault(c =>
            (!string.IsNullOrWhiteSpace(args.OriginalRelativePath)
                && SsisPathGuard.NormalizeRelativeSsisPath(c.RelativePath).Equals(SsisPathGuard.NormalizeRelativeSsisPath(args.OriginalRelativePath), StringComparison.OrdinalIgnoreCase))
            || (!string.IsNullOrWhiteSpace(args.OriginalDtsId) && string.Equals(c.DtsId, args.OriginalDtsId, StringComparison.OrdinalIgnoreCase)));

        ConnectionManagerDocument? existingDoc = null;
        string? oldRel = null;
        if (existingEntry is not null)
        {
            oldRel = SsisPathGuard.NormalizeRelativeSsisPath(existingEntry.RelativePath);
            var oldPath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir2, oldRel);
            if (File.Exists(oldPath))
                existingDoc = SsisConnectionProjectIo.LoadConmgr(state, canonicalProjectDir2, oldRel, projectPassword2);
        }

        // Prevent clobbering another connection manager with the same filename.
        var colliding = project.ConnectionManagers.Any(c =>
            c != existingEntry && SsisPathGuard.NormalizeRelativeSsisPath(c.RelativePath).Equals(targetRel, StringComparison.OrdinalIgnoreCase));
        if (colliding)
            throw new RequestException("ALREADY_EXISTS", $"A project connection manager named '{targetRel}' already exists.");

        var dtsId = existingDoc?.DtsId is { Length: > 0 } existingId
            ? existingId
            : "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
        var encryptConmgrOnDisk = SsisConnectionProjectIo.CanEncryptOnDisk(state, project.ProtectionLevel, projectPassword2);
        var removals = new List<string>();
        if (!encryptConmgrOnDisk && existingDoc is not null)
            removals.AddRange(SsisConnectionSecretHelper.PasswordsOnDisk(oldRel!, [existingDoc]));

        var packageWrites = new List<(string Path, string Xml)>();
        if (existingDoc is not null && existingDoc.ObjectName != objectName)
        {
            var references = new SsisConnectionReferences(existingDoc, project: true);
            foreach (var (relative, path, package) in SsisConnectionProjectIo.ProjectPackages(
                state, project, canonicalProjectDir2, projectPassword2, token))
            {
                if (!references.Rebind(package, objectName, dtsId, toProject: true)) continue;
                if (!SsisConnectionProjectIo.CanEncryptOnDisk(state, package.ProtectionLevel, projectPassword2))
                    removals.AddRange(SsisConnectionSecretHelper.PasswordsOnDisk(relative, package.ConnectionManagers));
                packageWrites.Add(SsisConnectionProjectIo.PreparePackage(state, path, package, package.ProtectionLevel, projectPassword2));
            }
        }
        SsisConnectionSecretHelper.RequirePasswordRemovalConfirmation(removals, args.ConfirmedPasswordRemoval);
        var effectivePassword = ResolveEffectivePassword(args, "project", dtsId, existingDoc, packageRelativePath: null);

        var updatedDoc = existingDoc ?? new ConnectionManagerDocument
        {
            DtsId = dtsId,
            RefId = $"Project.ConnectionManagers[{objectName}]",
            ObjectName = objectName,
            CreationName = args.CreationName.Trim()
        };
        updatedDoc.DtsId = dtsId;
        updatedDoc.RefId = $"Project.ConnectionManagers[{objectName}]";
        updatedDoc.ObjectName = objectName;
        updatedDoc.CreationName = args.CreationName.Trim();
        updatedDoc.Description = string.IsNullOrWhiteSpace(args.Description) ? null : args.Description;
        updatedDoc.DelayValidation = args.DelayValidation;
        updatedDoc.RetainSameConnection = args.RetainSameConnection;
        updatedDoc.HttpServerUserName = args.HttpServerUserName ?? updatedDoc.HttpServerUserName;
        updatedDoc.ConnectionString = encryptConmgrOnDisk
            ? SsisConnectionSecretHelper.MergePassword(sanitizedIncoming, effectivePassword)
            : sanitizedIncoming;
        if (!encryptConmgrOnDisk) SsisConnectionSecretHelper.StripSensitiveRawObjectData(updatedDoc);
        updatedDoc.PropertyExpressions.Clear();
        foreach (var expr in args.PropertyExpressions)
            updatedDoc.PropertyExpressions.Add(new SsisPropertyExpression(expr.Name.Trim(), expr.Expression));

        if (existingEntry is not null)
        {
            existingEntry.Name = targetRel;
            existingEntry.RelativePath = targetRel;
            existingEntry.DtsId = dtsId;
        }
        else
        {
            project.ConnectionManagers.Add(new SsisProjectConnectionEntry
            {
                Name = targetRel,
                RelativePath = targetRel,
                DtsId = dtsId
            });
        }

        // Prepare all packages before publishing the rename. Retain the original file until the whole write succeeds.
        SsisProjectProtectionCascade.ExecuteAtomicWritePlan([
            SsisConnectionProjectIo.PrepareConmgr(state, canonicalProjectDir2, targetRel, updatedDoc, project.ProtectionLevel, projectPassword2),
            .. packageWrites,
            SsisConnectionProjectIo.PrepareProject(state, project, resolvedDtproj, projectPassword2)
        ]);
        foreach (var write in packageWrites) SsisFileRevisions.RequireReload(write.Path);
        if (existingEntry is not null && oldRel is not null && !SsisProjectProtectionCascade.PathComparer.Equals(oldRel, targetRel))
        {
            var oldPath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir2, oldRel);
            if (File.Exists(oldPath)) File.Delete(oldPath);
        }
        var resultDto = SsisConnectionProjectIo.ToRedactedDto(state, args.SolutionSessionId, args.ProjectKey, "project", updatedDoc, relativePath: targetRel,
            fileSha256: SsisFileRevisions.HashFile(SsisPathGuard.ResolveContainedPath(canonicalProjectDir2, targetRel)));
        return new SsisStudioSaveConnectionResult(resultDto);
    }

    private ConnectionManagerDocument UpsertPackageConnection(
        DtsxPackage pkg,
        SsisStudioSaveConnectionArgs args,
        string safeName,
        string sanitizedIncoming,
        string pkgRel,
        bool encryptOnDisk,
        out bool rebound)
    {
        var objectName = safeName.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase) ? safeName[..^7] : safeName;
        var existing = pkg.ConnectionManagers.FirstOrDefault(c =>
            (!string.IsNullOrWhiteSpace(args.OriginalDtsId) && string.Equals(c.DtsId, args.OriginalDtsId, StringComparison.OrdinalIgnoreCase)));

        if (pkg.ConnectionManagers.Any(c => c != existing && string.Equals(c.ObjectName, objectName, StringComparison.OrdinalIgnoreCase)))
            throw new RequestException("ALREADY_EXISTS", $"A package connection manager named '{objectName}' already exists in '{pkg.ObjectName}'.");

        var dtsId = existing?.DtsId is { Length: > 0 } existingId
            ? existingId
            : "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
        if (!encryptOnDisk)
            SsisConnectionSecretHelper.RequirePasswordRemovalConfirmation(
                SsisConnectionSecretHelper.PasswordsOnDisk(pkgRel, pkg.ConnectionManagers), args.ConfirmedPasswordRemoval);
        var effectivePassword = ResolveEffectivePassword(args, "package", dtsId, existing, pkgRel);
        rebound = existing is not null && existing.ObjectName != objectName
            && new SsisConnectionReferences(existing, project: false).Rebind(pkg, objectName, dtsId, toProject: false);

        var doc = existing ?? new ConnectionManagerDocument
        {
            DtsId = dtsId,
            RefId = $"Package.ConnectionManagers[{objectName}]",
            ObjectName = objectName,
            CreationName = args.CreationName.Trim()
        };
        doc.DtsId = dtsId;
        doc.RefId = $"Package.ConnectionManagers[{objectName}]";
        doc.ObjectName = objectName;
        doc.CreationName = args.CreationName.Trim();
        doc.Description = string.IsNullOrWhiteSpace(args.Description) ? null : args.Description;
        doc.DelayValidation = args.DelayValidation;
        doc.RetainSameConnection = args.RetainSameConnection;
        doc.HttpServerUserName = args.HttpServerUserName ?? doc.HttpServerUserName;
        doc.ConnectionString = encryptOnDisk
            ? SsisConnectionSecretHelper.MergePassword(sanitizedIncoming, effectivePassword)
            : sanitizedIncoming;
        if (!encryptOnDisk) SsisConnectionSecretHelper.StripSensitiveRawObjectData(doc);
        doc.PropertyExpressions.Clear();
        foreach (var expr in args.PropertyExpressions)
            doc.PropertyExpressions.Add(new SsisPropertyExpression(expr.Name.Trim(), expr.Expression));

        if (existing is null)
            pkg.ConnectionManagers.Add(doc);
        return doc;
    }

    private static void ValidateConnectionLayout(SsisStudioSaveConnectionArgs args, ConnectionManagerDocument? existingDoc)
    {
        var creation = args.CreationName.Trim().ToUpperInvariant();
        var oldCreation = existingDoc?.CreationName.ToUpperInvariant();
        if (existingDoc is not null && oldCreation != creation && (creation is "HTTP" or "SMTP" || oldCreation is "HTTP" or "SMTP"))
            throw new RequestException("INVALID_PARAMS", "Create a new connection manager to switch to or from HTTP or SMTP.");

        // Preserve custom providers with a known, editable ConnectionString element.
        // Never invent that layout for a provider whose format we do not know.
        var raw = existingDoc?.RawObjectData;
        var generic = raw?.Element(SsisNamespaces.Dts + "ConnectionManager");
        var nativeMail = creation == "SMTP" && raw?.Element("SmtpConnectionManager") is not null;
        var supported = creation is "HTTP" or "SMTP"
            || creation.Split(':')[0] is "OLEDB" or "ADO.NET" or "FILE" or "MULTIFILE" or "FLATFILE" or "EXCEL"
            || oldCreation == creation && generic?.Attribute(SsisNamespaces.Dts + "ConnectionString") is not null;
        if (!supported || raw is not null && (generic is null && !nativeMail || raw.Elements().Skip(1).Any()))
            throw new RequestException("INVALID_PARAMS", "This connection manager type or XML layout cannot be saved here. Edit it in Visual Studio.");

        if (creation != "HTTP" && args.HttpServerUserName is not null)
            throw new RequestException("INVALID_PARAMS", "A server user name is only supported for HTTP.");
        if (creation == "HTTP" && !ConnectionStringSanitizer.IsPublicHttpUrl(args.ConnectionString))
            throw new RequestException("INVALID_PARAMS", "Enter an HTTP or HTTPS URL without embedded credentials.");
        if (creation == "SMTP" && !ConnectionStringSanitizer.SplitSegments(args.ConnectionString).Any(segment =>
                ConnectionStringSanitizer.TryParseSegment(segment, out var key, out var value, out _)
                && key.Equals("SmtpServer", StringComparison.OrdinalIgnoreCase)
                && !string.IsNullOrWhiteSpace(value) && value.IndexOfAny([';', '=', '"', '\'']) < 0))
            throw new RequestException("INVALID_PARAMS", "Enter the SMTP server name.");
    }

    private string? ResolveEffectivePassword(
        SsisStudioSaveConnectionArgs args,
        string scope,
        string dtsId,
        ConnectionManagerDocument? existingDoc,
        string? packageRelativePath)
    {
        ValidateConnectionLayout(args, existingDoc);
        if (args.CreationName.Trim().ToUpperInvariant() is "HTTP" or "SMTP")
        {
            // A SQL Password keyword is not a supported credential format for either provider.
            if (args.ClearPassword == true || !string.IsNullOrEmpty(args.SecretSlotOwnerId))
                throw new RequestException("INVALID_PARAMS", "This editor cannot set passwords for HTTP or SMTP. Configure credentials in Visual Studio.");
            return null;
        }

        var canonicalOwnerId = SsisConnectionSecretHelper.SecretSlotOwnerId(scope, dtsId, packageRelativePath);
        if (args.ClearPassword == true)
        {
            state.RemoveSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", canonicalOwnerId, "Password");
            if (!string.IsNullOrWhiteSpace(args.SecretSlotOwnerId) && args.SecretSlotOwnerId != canonicalOwnerId)
                state.RemoveSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", args.SecretSlotOwnerId, "Password");
            return null;
        }

        if (!string.IsNullOrWhiteSpace(args.SecretSlotOwnerId)
            && state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", args.SecretSlotOwnerId, "Password", out var staged)
            && !string.IsNullOrEmpty(staged))
        {
            if (args.SecretSlotOwnerId != canonicalOwnerId)
            {
                state.SetSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", canonicalOwnerId, "Password", staged);
                state.RemoveSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", args.SecretSlotOwnerId, "Password");
            }
            return staged;
        }

        if (state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", canonicalOwnerId, "Password", out var existingSlot)
            && !string.IsNullOrEmpty(existingSlot))
        {
            return existingSlot;
        }

        return existingDoc is not null
            ? SsisConnectionSecretHelper.ExtractPassword(existingDoc.ConnectionString, existingDoc.RawObjectData)
            : null;
    }
}

internal sealed class DeleteConnectionHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.deleteConnection";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioDeleteConnectionArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        var scope = args.Scope.Trim().ToLowerInvariant();
        if (scope is not ("project" or "package"))
            throw new RequestException("INVALID_PARAMS", "scope must be 'project' or 'package'.");

        if (args.IsStandalone == true)
        {
            var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
            var preResolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath);
            using var pkgLock = await state.AcquireFileLockAsync(preResolvedPkg, token).ConfigureAwait(false);
            state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var pw);
            var password = string.IsNullOrEmpty(pw) ? null : pw;
            var (pkg, resolvedPkg) = SsisConnectionProjectIo.LoadPackage(state, canonicalRoot, args.ProjectPath, password);
            var pkgRel = Path.GetRelativePath(canonicalRoot, resolvedPkg).Replace('\\', '/');
            var removed = RemoveFromPackage(pkg, args, pkgRel, password);
            if (removed) SsisConnectionProjectIo.SavePackage(state, resolvedPkg, pkg, pkg.ProtectionLevel, password);
            return new SsisStudioDeleteConnectionResult(removed);
        }

        var canonicalRootProj = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var preResolvedDtproj = SsisPathGuard.ResolveContainedPath(canonicalRootProj, args.ProjectPath);
        var preProjectDir = SsisPathGuard.CanonicalizeRoot(Path.GetDirectoryName(preResolvedDtproj)
            ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Project directory could not be resolved."));

        if (scope == "package")
        {
            if (string.IsNullOrWhiteSpace(args.PackageRelativePath))
                throw new RequestException("INVALID_PARAMS", "packageRelativePath is required for package-scoped connection managers.");
            var pkgRel = SsisPathGuard.NormalizeRelativeSsisPath(args.PackageRelativePath);
            var preResolvedPkg = SsisPathGuard.ResolveContainedPath(preProjectDir, pkgRel);
            using var fileLock = await state.AcquireFileLocksAsync([preResolvedDtproj, preResolvedPkg], token).ConfigureAwait(false);
            var (_, canonicalProjectDir, _, projectPassword) = SsisConnectionProjectIo.LoadProject(
                state, args.SolutionSessionId, args.RootPath, args.ProjectPath, args.ProjectKey);
            var (pkg, resolvedPkg) = SsisConnectionProjectIo.LoadPackage(state, canonicalProjectDir, pkgRel, projectPassword);
            var removed = RemoveFromPackage(pkg, args, pkgRel, projectPassword);
            if (removed) SsisConnectionProjectIo.SavePackage(state, resolvedPkg, pkg, pkg.ProtectionLevel, projectPassword);
            return new SsisStudioDeleteConnectionResult(removed);
        }

        string? relHintPath = null;
        if (!string.IsNullOrWhiteSpace(args.RelativePath))
        {
            relHintPath = SsisPathGuard.ResolveContainedPath(preProjectDir, SsisPathGuard.NormalizeRelativeSsisPath(args.RelativePath));
        }
        using var projLock = await state.AcquireFileLocksAsync([preResolvedDtproj, relHintPath], token).ConfigureAwait(false);

        var (project, canonicalProjectDir2, resolvedDtproj, projectPassword2) = SsisConnectionProjectIo.LoadProject(
            state, args.SolutionSessionId, args.RootPath, args.ProjectPath, args.ProjectKey);

        var entry = project.ConnectionManagers.FirstOrDefault(c =>
            (!string.IsNullOrWhiteSpace(args.RelativePath)
                && SsisPathGuard.NormalizeRelativeSsisPath(c.RelativePath).Equals(SsisPathGuard.NormalizeRelativeSsisPath(args.RelativePath), StringComparison.OrdinalIgnoreCase))
            || (!string.IsNullOrWhiteSpace(args.DtsId) && string.Equals(c.DtsId, args.DtsId, StringComparison.OrdinalIgnoreCase)));
        if (entry is null) return new SsisStudioDeleteConnectionResult(false);

        var rel = SsisPathGuard.NormalizeRelativeSsisPath(entry.RelativePath);
        var filePath = SsisPathGuard.ResolveContainedPath(canonicalProjectDir2, rel);
        string? docDtsId = null;
        if (File.Exists(filePath))
        {
            try
            {
                var parsed = SsisConnectionProjectIo.LoadConmgr(state, canonicalProjectDir2, rel, projectPassword2);
                if (!string.IsNullOrWhiteSpace(parsed.DtsId)) docDtsId = parsed.DtsId;
            }
            catch
            {
                // Still allow deleting a corrupt .conmgr entry while scrubbing fallback keys below.
            }
        }

        // Validate project writability and persist .dtproj BEFORE removing the .conmgr file from disk.
        project.ConnectionManagers.Remove(entry);
        SsisConnectionProjectIo.SaveProject(state, project, resolvedDtproj, projectPassword2);
        if (File.Exists(filePath)) File.Delete(filePath);

        foreach (var candidateKey in new[] { entry.DtsId, docDtsId, args.DtsId, rel })
        {
            if (string.IsNullOrWhiteSpace(candidateKey)) continue;
            var ownerId = SsisConnectionSecretHelper.SecretSlotOwnerId("project", candidateKey);
            state.RemoveSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", ownerId, "Password");
        }
        return new SsisStudioDeleteConnectionResult(true);
    }

    private bool RemoveFromPackage(DtsxPackage pkg, SsisStudioDeleteConnectionArgs args, string pkgRel, string? password)
    {
        var dtsId = args.DtsId;
        var match = pkg.ConnectionManagers.FirstOrDefault(c =>
            !string.IsNullOrWhiteSpace(dtsId)
            && (string.Equals(c.DtsId, dtsId, StringComparison.OrdinalIgnoreCase)
                || string.Equals(c.ObjectName, dtsId, StringComparison.OrdinalIgnoreCase)));
        if (match is null) return false;
        if (!SsisConnectionProjectIo.CanEncryptOnDisk(state, pkg.ProtectionLevel, password))
            SsisConnectionSecretHelper.RequirePasswordRemovalConfirmation(
                SsisConnectionSecretHelper.PasswordsOnDisk(pkgRel, pkg.ConnectionManagers.Where(doc => doc != match)), args.ConfirmedPasswordRemoval);
        pkg.ConnectionManagers.Remove(match);
        var key = !string.IsNullOrWhiteSpace(match.DtsId) ? match.DtsId : match.ObjectName;
        var ownerId = SsisConnectionSecretHelper.SecretSlotOwnerId("package", key, pkgRel);
        state.RemoveSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", ownerId, "Password");
        return true;
    }
}

internal sealed class MoveConnectionScopeHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.moveConnectionScope";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioMoveConnectionScopeArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectPath, nameof(args.ProjectPath), SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);

        var sourceScope = args.SourceScope.Trim().ToLowerInvariant();
        var targetScope = args.TargetScope.Trim().ToLowerInvariant();
        if (sourceScope == targetScope || sourceScope is not ("project" or "package") || targetScope is not ("project" or "package"))
            throw new RequestException("INVALID_PARAMS", "Move requires opposite valid scopes ('project' <-> 'package').");

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var preResolvedDtproj = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath);
        var preProjectDir = SsisPathGuard.CanonicalizeRoot(Path.GetDirectoryName(preResolvedDtproj)
            ?? throw new SsisCoreException(SsisErrorCodes.PathViolation, "Project directory could not be resolved."));

        string? pkgLockPath = null;
        string? conmgrLockPath = null;
        if (sourceScope == "package" && targetScope == "project")
        {
            if (string.IsNullOrWhiteSpace(args.SourcePackageRelativePath))
                throw new RequestException("INVALID_PARAMS", "sourcePackageRelativePath is required to promote a package connection.");
            pkgLockPath = SsisPathGuard.ResolveContainedPath(preProjectDir, SsisPathGuard.NormalizeRelativeSsisPath(args.SourcePackageRelativePath));
        }
        else
        {
            if (string.IsNullOrWhiteSpace(args.TargetPackageRelativePath))
                throw new RequestException("INVALID_PARAMS", "targetPackageRelativePath is required to demote a project connection.");
            pkgLockPath = SsisPathGuard.ResolveContainedPath(preProjectDir, SsisPathGuard.NormalizeRelativeSsisPath(args.TargetPackageRelativePath));
            if (!string.IsNullOrWhiteSpace(args.RelativePath))
                conmgrLockPath = SsisPathGuard.ResolveContainedPath(preProjectDir, SsisPathGuard.NormalizeRelativeSsisPath(args.RelativePath));
        }

        var resolvedDtproj = preResolvedDtproj;
        var (moveLock, project, canonicalProjectDir, projectPassword, _, locked) =
            await SsisProjectProtectionCascade.AcquireProjectWriteLocksAsync(
                state, args.SolutionSessionId, args.RootPath, args.ProjectPath, args.ProjectKey,
                resolvedDtproj, preProjectDir, paramsPath: null, includeMembers: sourceScope == "project",
                token, additionalPaths: [pkgLockPath, conmgrLockPath]).ConfigureAwait(false);
        using var moveLease = moveLock;
        if (locked) throw new RequestException("PERMISSION_DENIED", "Unlock the SSIS project before moving connection managers.");
        SsisProjectProtectionCascade.RequireReadableManifest(project, resolvedDtproj);

        if (sourceScope == "package" && targetScope == "project")
        {
            var srcPkgRel = SsisPathGuard.NormalizeRelativeSsisPath(args.SourcePackageRelativePath!);
            var (pkg, resolvedPkg) = SsisConnectionProjectIo.LoadPackage(state, canonicalProjectDir, srcPkgRel, projectPassword);
            var match = pkg.ConnectionManagers.FirstOrDefault(c =>
                !string.IsNullOrWhiteSpace(args.DtsId)
                && (string.Equals(c.DtsId, args.DtsId, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(c.ObjectName, args.DtsId, StringComparison.OrdinalIgnoreCase)))
                ?? throw new RequestException("NOT_FOUND", "Package connection manager could not be found.");

            var safeName = SsisPathGuard.NormalizeRelativeSsisPath(match.ObjectName);
            var targetRel = safeName.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase) ? safeName : $"{safeName}.conmgr";
            if (project.ConnectionManagers.Any(c => SsisPathGuard.NormalizeRelativeSsisPath(c.RelativePath).Equals(targetRel, StringComparison.OrdinalIgnoreCase)))
                throw new RequestException("ALREADY_EXISTS", $"A project connection manager named '{targetRel}' already exists.");

            var oldKey = !string.IsNullOrWhiteSpace(match.DtsId) ? match.DtsId : match.ObjectName;
            var oldOwner = SsisConnectionSecretHelper.SecretSlotOwnerId("package", oldKey, srcPkgRel);
            var newDtsId = !string.IsNullOrWhiteSpace(match.DtsId) ? match.DtsId : "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
            var newOwner = SsisConnectionSecretHelper.SecretSlotOwnerId("project", newDtsId);
            var encryptProjectOnDisk = SsisConnectionProjectIo.CanEncryptOnDisk(state, project.ProtectionLevel, projectPassword);
            var encryptPackageOnDisk = SsisConnectionProjectIo.CanEncryptOnDisk(state, pkg.ProtectionLevel, projectPassword);
            SsisConnectionSecretHelper.RequirePasswordRemovalConfirmation(
                SsisConnectionSecretHelper.PasswordsOnDisk(srcPkgRel, pkg.ConnectionManagers.Where(
                    doc => doc == match ? !encryptProjectOnDisk : !encryptPackageOnDisk)), args.ConfirmedPasswordRemoval);
            var sanitizedPromote = ConnectionStringSanitizer.StripSensitiveKeys(match.ConnectionString ?? string.Empty);
            if (state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", oldOwner, "Password", out var staged)
                && !string.IsNullOrEmpty(staged))
            {
                match.ConnectionString = encryptProjectOnDisk
                    ? SsisConnectionSecretHelper.MergePassword(sanitizedPromote, staged)
                    : sanitizedPromote;
            }
            else if (!encryptProjectOnDisk)
            {
                match.ConnectionString = sanitizedPromote;
            }
            if (!encryptProjectOnDisk) SsisConnectionSecretHelper.StripSensitiveRawObjectData(match);

            var rebound = new SsisConnectionReferences(match, project: false).Rebind(pkg, match.ObjectName, newDtsId, toProject: true);
            match.DtsId = newDtsId;
            match.RefId = $"Project.ConnectionManagers[{match.ObjectName}]";
            project.ConnectionManagers.Add(new SsisProjectConnectionEntry { Name = targetRel, RelativePath = targetRel, DtsId = newDtsId });
            pkg.ConnectionManagers.Remove(match);
            SsisProjectProtectionCascade.ExecuteAtomicWritePlan([
                SsisConnectionProjectIo.PrepareConmgr(state, canonicalProjectDir, targetRel, match, project.ProtectionLevel, projectPassword),
                SsisConnectionProjectIo.PrepareProject(state, project, resolvedDtproj, projectPassword),
                SsisConnectionProjectIo.PreparePackage(state, resolvedPkg, pkg, pkg.ProtectionLevel, projectPassword)
            ]);
            if (rebound) SsisFileRevisions.RequireReload(resolvedPkg);
            if (!string.IsNullOrEmpty(staged))
            {
                state.SetSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", newOwner, "Password", staged);
                state.RemoveSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", oldOwner, "Password");
            }

            var dto = SsisConnectionProjectIo.ToRedactedDto(state, args.SolutionSessionId, args.ProjectKey, "project", match, relativePath: targetRel);
            return new SsisStudioSaveConnectionResult(dto);
        }

        // Demote: Project -> Package
        var dstPkgRel = SsisPathGuard.NormalizeRelativeSsisPath(args.TargetPackageRelativePath!);
        var projEntry = project.ConnectionManagers.FirstOrDefault(c =>
            (!string.IsNullOrWhiteSpace(args.RelativePath)
                && SsisPathGuard.NormalizeRelativeSsisPath(c.RelativePath).Equals(SsisPathGuard.NormalizeRelativeSsisPath(args.RelativePath), StringComparison.OrdinalIgnoreCase))
            || (!string.IsNullOrWhiteSpace(args.DtsId) && string.Equals(c.DtsId, args.DtsId, StringComparison.OrdinalIgnoreCase)))
            ?? throw new RequestException("NOT_FOUND", "Project connection manager could not be found.");

        var srcRel = SsisPathGuard.NormalizeRelativeSsisPath(projEntry.RelativePath);
        var doc = SsisConnectionProjectIo.LoadConmgr(state, canonicalProjectDir, srcRel, projectPassword);
        var (dstPkg, resolvedDstPkg) = SsisConnectionProjectIo.LoadPackage(state, canonicalProjectDir, dstPkgRel, projectPassword);
        if (dstPkg.ConnectionManagers.Any(c => string.Equals(c.ObjectName, doc.ObjectName, StringComparison.OrdinalIgnoreCase)))
            throw new RequestException("ALREADY_EXISTS", $"Package '{dstPkg.ObjectName}' already has a connection manager named '{doc.ObjectName}'.");

        var references = new SsisConnectionReferences(doc, project: true);
        foreach (var (relative, _, sibling) in SsisConnectionProjectIo.ProjectPackages(
            state, project, canonicalProjectDir, projectPassword, token, except: resolvedDstPkg))
        {
            if (references.IsUsedIn(sibling))
                throw new RequestException("INVALID_PARAMS",
                    $"Package '{relative}' also uses this project connection. Reassign its references before demoting the connection.");
        }

        var prevKey = !string.IsNullOrWhiteSpace(doc.DtsId) ? doc.DtsId : srcRel;
        var prevOwner = SsisConnectionSecretHelper.SecretSlotOwnerId("project", prevKey);
        var nextDtsId = !string.IsNullOrWhiteSpace(doc.DtsId) ? doc.DtsId : "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
        var nextOwner = SsisConnectionSecretHelper.SecretSlotOwnerId("package", nextDtsId, dstPkgRel);
        var encryptDstPkgOnDisk = SsisConnectionProjectIo.CanEncryptOnDisk(state, dstPkg.ProtectionLevel, projectPassword);
        _ = SsisConnectionProjectIo.CanEncryptOnDisk(state, project.ProtectionLevel, projectPassword);
        if (!encryptDstPkgOnDisk)
            SsisConnectionSecretHelper.RequirePasswordRemovalConfirmation(
                SsisConnectionSecretHelper.PasswordsOnDisk(dstPkgRel, dstPkg.ConnectionManagers)
                    .Concat(SsisConnectionSecretHelper.PasswordsOnDisk(srcRel, [doc])), args.ConfirmedPasswordRemoval);
        var sanitizedDemote = ConnectionStringSanitizer.StripSensitiveKeys(doc.ConnectionString ?? string.Empty);
        if (state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", prevOwner, "Password", out var prevSecret)
            && !string.IsNullOrEmpty(prevSecret))
        {
            doc.ConnectionString = encryptDstPkgOnDisk
                ? SsisConnectionSecretHelper.MergePassword(sanitizedDemote, prevSecret)
                : sanitizedDemote;
        }
        else if (!encryptDstPkgOnDisk)
        {
            doc.ConnectionString = sanitizedDemote;
        }
        if (!encryptDstPkgOnDisk) SsisConnectionSecretHelper.StripSensitiveRawObjectData(doc);

        var demotedBindings = references.Rebind(dstPkg, doc.ObjectName, nextDtsId, toProject: false);
        doc.DtsId = nextDtsId;
        doc.RefId = $"Package.ConnectionManagers[{doc.ObjectName}]";
        dstPkg.ConnectionManagers.Add(doc);
        // Persist updated .dtproj BEFORE deleting the old .conmgr file from disk.
        project.ConnectionManagers.Remove(projEntry);
        SsisProjectProtectionCascade.ExecuteAtomicWritePlan([
            SsisConnectionProjectIo.PreparePackage(state, resolvedDstPkg, dstPkg, dstPkg.ProtectionLevel, projectPassword),
            SsisConnectionProjectIo.PrepareProject(state, project, resolvedDtproj, projectPassword)
        ]);
        if (demotedBindings) SsisFileRevisions.RequireReload(resolvedDstPkg);
        if (!string.IsNullOrEmpty(prevSecret))
        {
            state.SetSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", nextOwner, "Password", prevSecret);
            state.RemoveSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", prevOwner, "Password");
        }
        var srcFile = SsisPathGuard.ResolveContainedPath(canonicalProjectDir, srcRel);
        if (File.Exists(srcFile)) File.Delete(srcFile);

        var demotedDto = SsisConnectionProjectIo.ToRedactedDto(state, args.SolutionSessionId, args.ProjectKey, "package", doc, packageRelativePath: dstPkgRel);
        return new SsisStudioSaveConnectionResult(demotedDto);
    }
}

internal sealed class TestConnectionHandler(SsisConnectionTestService testService) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.testConnection";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        var args = SsisStudioLimits.Deserialize<SsisStudioTestConnectionArgs>(parameters, json);
        return await testService.TestConnectionAsync(args, token).ConfigureAwait(false);
    }
}
