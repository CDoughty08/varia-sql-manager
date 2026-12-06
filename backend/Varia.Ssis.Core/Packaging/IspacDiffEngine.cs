using System.Security.Cryptography;
using System.Text;
using System.Xml.Linq;
using Varia.Ssis.Core.Crypto;

namespace Varia.Ssis.Core.Packaging;

/// <summary>
/// Pre-Deploy Diff Engine comparing a local built <c>.ispac</c> against an existing <c>SSISDB</c>
/// <c>.ispac</c> archive (or catalog metadata snapshot). Reports added, removed, modified, and
/// unchanged packages, project parameters, connection managers, and manifest properties while
/// strictly redacting all sensitive values and connection passwords.
/// </summary>
public static class IspacDiffEngine
{
    public static IspacDiffResult CompareArchives(
        Stream localIspacStream,
        Stream? remoteIspacStream,
        string? localPassword = null,
        string? remotePassword = null,
        long? remoteRevisionLsn = null,
        string? remoteLastDeployed = null,
        ISsisPasswordCrypto? crypto = null)
    {
        ArgumentNullException.ThrowIfNull(localIspacStream);
        var passwordCrypto = crypto ?? SsisPasswordCrypto.Default;
        var local = IspacExtractor.ReadArchiveContents(localIspacStream, localPassword, passwordCrypto);

        if (remoteIspacStream is null)
        {
            return BuildNewProjectDiff(local);
        }

        var remote = IspacExtractor.ReadArchiveContents(remoteIspacStream, remotePassword ?? localPassword, passwordCrypto);
        return CompareContents(local, remote, remoteRevisionLsn, remoteLastDeployed);
    }

    public static IspacDiffResult CompareFiles(
        string localIspacPath,
        string? remoteIspacPath,
        string? localPassword = null,
        string? remotePassword = null,
        long? remoteRevisionLsn = null,
        string? remoteLastDeployed = null,
        ISsisPasswordCrypto? crypto = null)
    {
        using var localStream = new FileStream(localIspacPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (string.IsNullOrWhiteSpace(remoteIspacPath) || !File.Exists(remoteIspacPath))
        {
            return CompareArchives(localStream, null, localPassword, remotePassword, remoteRevisionLsn, remoteLastDeployed, crypto);
        }

        using var remoteStream = new FileStream(remoteIspacPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        return CompareArchives(localStream, remoteStream, localPassword, remotePassword, remoteRevisionLsn, remoteLastDeployed, crypto);
    }

    /// <summary>
    /// Fallback comparison when a live <c>SSISDB</c> revision cannot be downloaded via <c>catalog.get_project</c>
    /// (for example on a SQL-Auth box server where <c>get_project</c> raises Error 27123, while read-only views
    /// still report existing package names, parameters, and revision LSN).
    /// </summary>
    public static IspacDiffResult CompareAgainstCatalogSummary(
        Stream localIspacStream,
        IReadOnlyCollection<string> remotePackageNames,
        IReadOnlyCollection<string> remoteParameterNames,
        long? remoteRevisionLsn,
        string? remoteLastDeployed,
        string? localPassword = null,
        ISsisPasswordCrypto? crypto = null)
    {
        ArgumentNullException.ThrowIfNull(localIspacStream);
        var local = IspacExtractor.ReadArchiveContents(localIspacStream, localPassword, crypto ?? SsisPasswordCrypto.Default);
        var items = new List<IspacDiffItem>();

        var remotePkgs = new HashSet<string>(remotePackageNames, StringComparer.OrdinalIgnoreCase);
        var localPkgs = new HashSet<string>(local.Packages.Keys, StringComparer.OrdinalIgnoreCase);

        foreach (var pkg in local.Packages.Keys.OrderBy(k => k, StringComparer.Ordinal))
        {
            if (!remotePkgs.Contains(pkg))
            {
                items.Add(new IspacDiffItem("package", pkg, IspacDiffChangeKind.Added, "New package to deploy"));
            }
            else
            {
                items.Add(new IspacDiffItem("package", pkg, IspacDiffChangeKind.Modified, "Exists in SSISDB (archive download requires Windows Auth for deep diff)"));
            }
        }
        foreach (var pkg in remotePkgs.OrderBy(k => k, StringComparer.Ordinal))
        {
            if (!localPkgs.Contains(pkg))
            {
                items.Add(new IspacDiffItem("package", pkg, IspacDiffChangeKind.Removed, "Removed from local project"));
            }
        }

        var localParams = ParseParametersSafe(local.ProjectParamsXml);
        var remoteParams = new HashSet<string>(remoteParameterNames, StringComparer.OrdinalIgnoreCase);
        foreach (var param in localParams.Values.OrderBy(p => p.Name, StringComparer.Ordinal))
        {
            if (!remoteParams.Contains(param.Name))
            {
                items.Add(new IspacDiffItem("parameter", "$Project::" + param.Name, IspacDiffChangeKind.Added, DescribeParameterSafe(param)));
            }
            else
            {
                items.Add(new IspacDiffItem("parameter", "$Project::" + param.Name, IspacDiffChangeKind.Unchanged, param.Sensitive ? "Sensitive parameter (value redacted)" : "Present in SSISDB"));
            }
        }
        foreach (var remoteParam in remoteParams.OrderBy(k => k, StringComparer.Ordinal))
        {
            if (!localParams.ContainsKey(remoteParam))
            {
                items.Add(new IspacDiffItem("parameter", "$Project::" + remoteParam, IspacDiffChangeKind.Removed, "Removed from local Project.params"));
            }
        }

        foreach (var conn in local.ConnectionManagers.Keys.OrderBy(k => k, StringComparer.Ordinal))
        {
            items.Add(new IspacDiffItem("connectionManager", conn, IspacDiffChangeKind.Unchanged, "Project connection manager"));
        }

        return Summarize(isNewProject: false, remoteRevisionLsn, remoteLastDeployed, items);
    }

    private static IspacDiffResult BuildNewProjectDiff(IspacExtractor.ExtractedArchiveContents local)
    {
        var items = new List<IspacDiffItem>();
        foreach (var pkgName in local.Packages.Keys.OrderBy(k => k, StringComparer.Ordinal))
        {
            var detail = DescribePackageSummary(local.Packages[pkgName]);
            items.Add(new IspacDiffItem("package", pkgName, IspacDiffChangeKind.Added, detail));
        }

        var localParams = ParseParametersSafe(local.ProjectParamsXml);
        foreach (var param in localParams.Values.OrderBy(p => p.Name, StringComparer.Ordinal))
        {
            items.Add(new IspacDiffItem("parameter", "$Project::" + param.Name, IspacDiffChangeKind.Added, DescribeParameterSafe(param)));
        }

        foreach (var connName in local.ConnectionManagers.Keys.OrderBy(k => k, StringComparer.Ordinal))
        {
            items.Add(new IspacDiffItem("connectionManager", connName, IspacDiffChangeKind.Added, DescribeConnectionSafe(local.ConnectionManagers[connName])));
        }

        return Summarize(isNewProject: true, remoteRevisionLsn: null, remoteLastDeployed: null, items);
    }

    private static IspacDiffResult CompareContents(
        IspacExtractor.ExtractedArchiveContents local,
        IspacExtractor.ExtractedArchiveContents remote,
        long? remoteRevisionLsn,
        string? remoteLastDeployed)
    {
        var items = new List<IspacDiffItem>();

        // 1. Compare Packages (*.dtsx)
        var allPackageNames = local.Packages.Keys
            .Union(remote.Packages.Keys, StringComparer.OrdinalIgnoreCase)
            .OrderBy(k => k, StringComparer.Ordinal);

        foreach (var pkgName in allPackageNames)
        {
            var inLocal = local.Packages.TryGetValue(pkgName, out var localXml);
            var inRemote = remote.Packages.TryGetValue(pkgName, out var remoteXml);

            if (inLocal && !inRemote)
            {
                items.Add(new IspacDiffItem("package", pkgName, IspacDiffChangeKind.Added, DescribePackageSummary(localXml!)));
            }
            else if (!inLocal && inRemote)
            {
                items.Add(new IspacDiffItem("package", pkgName, IspacDiffChangeKind.Removed, "Removed from local project"));
            }
            else
            {
                var localHash = ComputeRedactedPackageFingerprint(localXml!);
                var remoteHash = ComputeRedactedPackageFingerprint(remoteXml!);
                if (localHash == remoteHash)
                {
                    items.Add(new IspacDiffItem("package", pkgName, IspacDiffChangeKind.Unchanged, "Unchanged"));
                }
                else
                {
                    var detail = DescribePackageDiff(localXml!, remoteXml!);
                    items.Add(new IspacDiffItem("package", pkgName, IspacDiffChangeKind.Modified, detail));
                }
            }
        }

        // 2. Compare Project Parameters (Project.params) — NEVER leak sensitive values!
        var localParams = ParseParametersSafe(local.ProjectParamsXml);
        var remoteParams = ParseParametersSafe(remote.ProjectParamsXml);
        var allParamNames = localParams.Keys
            .Union(remoteParams.Keys, StringComparer.OrdinalIgnoreCase)
            .OrderBy(k => k, StringComparer.Ordinal);

        foreach (var name in allParamNames)
        {
            var inLocal = localParams.TryGetValue(name, out var lp);
            var inRemote = remoteParams.TryGetValue(name, out var rp);

            if (inLocal && !inRemote)
            {
                items.Add(new IspacDiffItem("parameter", "$Project::" + lp!.Name, IspacDiffChangeKind.Added, DescribeParameterSafe(lp)));
            }
            else if (!inLocal && inRemote)
            {
                items.Add(new IspacDiffItem("parameter", "$Project::" + rp!.Name, IspacDiffChangeKind.Removed, "Removed parameter"));
            }
            else
            {
                var (changed, detail) = CompareParametersSafe(lp!, rp!);
                items.Add(new IspacDiffItem(
                    "parameter",
                    "$Project::" + lp!.Name,
                    changed ? IspacDiffChangeKind.Modified : IspacDiffChangeKind.Unchanged,
                    detail));
            }
        }

        // 3. Compare Connection Managers (*.conmgr) — ALWAYS scrub connection strings!
        var allConns = local.ConnectionManagers.Keys
            .Union(remote.ConnectionManagers.Keys, StringComparer.OrdinalIgnoreCase)
            .OrderBy(k => k, StringComparer.Ordinal);

        foreach (var connName in allConns)
        {
            var inLocal = local.ConnectionManagers.TryGetValue(connName, out var localConnXml);
            var inRemote = remote.ConnectionManagers.TryGetValue(connName, out var remoteConnXml);

            if (inLocal && !inRemote)
            {
                items.Add(new IspacDiffItem("connectionManager", connName, IspacDiffChangeKind.Added, DescribeConnectionSafe(localConnXml!)));
            }
            else if (!inLocal && inRemote)
            {
                items.Add(new IspacDiffItem("connectionManager", connName, IspacDiffChangeKind.Removed, "Removed connection manager"));
            }
            else
            {
                var localFingerprint = ComputeRedactedConnectionFingerprint(localConnXml!);
                var remoteFingerprint = ComputeRedactedConnectionFingerprint(remoteConnXml!);
                if (localFingerprint == remoteFingerprint)
                {
                    items.Add(new IspacDiffItem("connectionManager", connName, IspacDiffChangeKind.Unchanged, "Unchanged"));
                }
                else
                {
                    items.Add(new IspacDiffItem("connectionManager", connName, IspacDiffChangeKind.Modified, "Connection configuration changed (credentials redacted)"));
                }
            }
        }

        // 4. Compare Manifest protection level
        var localProt = ReadManifestProtectionLevel(local.ManifestXml);
        var remoteProt = ReadManifestProtectionLevel(remote.ManifestXml);
        if (!string.Equals(localProt, remoteProt, StringComparison.OrdinalIgnoreCase))
        {
            items.Add(new IspacDiffItem(
                "manifest",
                "@Project.manifest",
                IspacDiffChangeKind.Modified,
                $"Protection level changed: {remoteProt ?? "Unknown"} -> {localProt ?? "Unknown"}"));
        }

        return Summarize(isNewProject: false, remoteRevisionLsn, remoteLastDeployed, items);
    }

    private static IspacDiffResult Summarize(
        bool isNewProject,
        long? remoteRevisionLsn,
        string? remoteLastDeployed,
        List<IspacDiffItem> items)
    {
        var added = 0;
        var removed = 0;
        var modified = 0;
        var unchanged = 0;
        foreach (var item in items)
        {
            switch (item.Change)
            {
                case IspacDiffChangeKind.Added: added++; break;
                case IspacDiffChangeKind.Removed: removed++; break;
                case IspacDiffChangeKind.Modified: modified++; break;
                case IspacDiffChangeKind.Unchanged: unchanged++; break;
            }
        }

        return new IspacDiffResult(
            IsNewProject: isNewProject,
            RemoteRevisionLsn: remoteRevisionLsn,
            RemoteLastDeployed: remoteLastDeployed,
            AddedCount: added,
            RemovedCount: removed,
            ModifiedCount: modified,
            UnchangedCount: unchanged,
            Items: items);
    }

    private static Dictionary<string, SsisProjectParameter> ParseParametersSafe(string? xml)
    {
        var map = new Dictionary<string, SsisProjectParameter>(StringComparer.OrdinalIgnoreCase);
        if (string.IsNullOrWhiteSpace(xml))
        {
            return map;
        }
        try
        {
            var doc = ProjectParamsSerializer.Parse(xml);
            foreach (var p in doc.Parameters)
            {
                map[p.Name] = p;
            }
        }
        catch (SsisCoreException)
        {
            // Encrypted or unparseable without password — leave empty rather than throwing on diff summary.
        }
        return map;
    }

    private static string DescribeParameterSafe(SsisProjectParameter p)
    {
        if (p.Sensitive)
        {
            return p.Required ? "Sensitive, Required (value redacted)" : "Sensitive (value redacted)";
        }
        var preview = string.IsNullOrEmpty(p.Value) ? "(empty)" : Truncate(p.Value, 64);
        return p.Required ? $"Required · Default: {preview}" : $"Default: {preview}";
    }

    private static (bool Changed, string Detail) CompareParametersSafe(SsisProjectParameter local, SsisProjectParameter remote)
    {
        var diffs = new List<string>();
        if (local.DataType != remote.DataType) diffs.Add("data type");
        if (local.Required != remote.Required) diffs.Add($"required ({remote.Required} -> {local.Required})");
        if (local.Sensitive != remote.Sensitive) diffs.Add($"sensitive ({remote.Sensitive} -> {local.Sensitive})");

        if (local.Sensitive || remote.Sensitive)
        {
            // Compare presence or SHA-256 digest of decrypted sensitive values without EVER revealing plaintext!
            var localDigest = ComputeSecretDigest(local.Value, local.HasValue);
            var remoteDigest = ComputeSecretDigest(remote.Value, remote.HasValue);
            if (localDigest != remoteDigest)
            {
                diffs.Add("sensitive value updated (redacted)");
            }
        }
        else if (!string.Equals(local.Value ?? string.Empty, remote.Value ?? string.Empty, StringComparison.Ordinal))
        {
            diffs.Add($"default updated to {Truncate(local.Value ?? "(empty)", 48)}");
        }

        return diffs.Count == 0
            ? (false, local.Sensitive ? "Unchanged (sensitive)" : "Unchanged")
            : (true, string.Join(", ", diffs));
    }

    private static string ComputeSecretDigest(string? value, bool hasValue)
    {
        if (!hasValue) return "empty";
        if (string.IsNullOrEmpty(value)) return "present-opaque";
        return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    }

    private static string DescribeConnectionSafe(string conmgrXml)
    {
        try
        {
            var doc = ConnectionManagerSerializer.Parse(conmgrXml);
            var scrubbed = ConnectionStringSanitizer.StripSensitiveKeys(doc.ConnectionString ?? string.Empty);
            return string.IsNullOrWhiteSpace(scrubbed)
                ? doc.CreationName
                : $"{doc.CreationName} · {Truncate(scrubbed, 72)}";
        }
        catch (SsisCoreException)
        {
            return "Encrypted connection manager (redacted)";
        }
    }

    private static string ComputeRedactedConnectionFingerprint(string conmgrXml)
    {
        try
        {
            var doc = ConnectionManagerSerializer.Parse(conmgrXml);
            var scrubbed = ConnectionManagerSerializer.Write(doc, stripSensitive: true);
            return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(scrubbed)));
        }
        catch (SsisCoreException)
        {
            return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(conmgrXml)));
        }
    }

    private static string ComputeRedactedPackageFingerprint(string packageXml)
    {
        try
        {
            var pkg = DtsxSerializer.Parse(packageXml, IspacLimits.LargePackageXmlLimits);
            var canonical = DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit, stripSensitive: true);
            return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(canonical)));
        }
        catch (SsisCoreException)
        {
            return Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(packageXml)));
        }
    }

    private static string DescribePackageSummary(string packageXml)
    {
        try
        {
            var pkg = DtsxSerializer.Parse(packageXml, IspacLimits.LargePackageXmlLimits);
            return $"{pkg.Executables.Count} executable{(pkg.Executables.Count == 1 ? "" : "s")} · {pkg.Variables.Count} variable{(pkg.Variables.Count == 1 ? "" : "s")}";
        }
        catch (SsisCoreException)
        {
            return "Encrypted package";
        }
    }

    private static string DescribePackageDiff(string localXml, string remoteXml)
    {
        try
        {
            var local = DtsxSerializer.Parse(localXml, IspacLimits.LargePackageXmlLimits);
            var remote = DtsxSerializer.Parse(remoteXml, IspacLimits.LargePackageXmlLimits);
            var notes = new List<string>();
            if (local.Executables.Count != remote.Executables.Count)
            {
                notes.Add($"executables {remote.Executables.Count} -> {local.Executables.Count}");
            }
            if (local.Variables.Count != remote.Variables.Count)
            {
                notes.Add($"variables {remote.Variables.Count} -> {local.Variables.Count}");
            }
            if (local.ConnectionManagers.Count != remote.ConnectionManagers.Count)
            {
                notes.Add($"package connections {remote.ConnectionManagers.Count} -> {local.ConnectionManagers.Count}");
            }
            return notes.Count > 0 ? "Updated (" + string.Join(", ", notes) + ")" : "Package logical XML updated";
        }
        catch (SsisCoreException)
        {
            return "Package content changed";
        }
    }

    private static string? ReadManifestProtectionLevel(string manifestXml)
    {
        try
        {
            var doc = SsisXml.Parse(manifestXml);
            return doc.Root?.Attributes().FirstOrDefault(a => a.Name.LocalName == "ProtectionLevel")?.Value;
        }
        catch (SsisCoreException)
        {
            return null;
        }
    }

    private static string Truncate(string value, int maxLen) =>
        value.Length <= maxLen ? value : value[..(maxLen - 1)] + "…";
}
