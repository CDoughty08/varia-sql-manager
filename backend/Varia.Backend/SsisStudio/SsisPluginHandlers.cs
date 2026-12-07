using System.Text.Json;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Plugins;

namespace Varia.Backend.SsisStudio;

internal static class SsisPluginDtoMapper
{
    public static SsisStudioPluginDto ToDto(
        InstalledPluginInfo info,
        IReadOnlyList<ExternalToolProbeResult>? toolProbes = null)
    {
        var probes = toolProbes ?? info.ExternalToolProbes;
        return new SsisStudioPluginDto(
            Id: info.Manifest.Id,
            Version: info.Manifest.Version,
            DisplayName: info.Manifest.DisplayName,
            Description: info.Manifest.Description,
            CreationNames: [.. info.Manifest.CreationNames],
            EntryAssembly: info.Manifest.EntryAssembly,
            BundleSha256: info.BundleSha256,
            EntryAssemblySha256: info.EntryAssemblySha256,
            SupportedOs: [.. info.Manifest.SupportedOs],
            IsSupportedOnCurrentOs: info.IsSupportedOnCurrentOs,
            IntegrityStatus: info.IntegrityStatus,
            PinStatus: info.PinStatus,
            SignatureStatus: info.SignatureStatus,
            Publisher: info.Manifest.Signature?.Publisher,
            IlPortability: new SsisStudioPluginIlScanDto(
                AssemblyName: info.IlScan.AssemblyName,
                IsPureIl: info.IlScan.IsPureIl,
                IsCrossPlatformCompatible: info.IlScan.IsCrossPlatformCompatible,
                HasDynamicReflectionWarnings: info.IlScan.HasDynamicReflectionWarnings,
                Findings: info.IlScan.Findings.Select(f => new SsisStudioPluginIlFindingDto(
                    Kind: f.Kind,
                    Severity: f.Severity,
                    Symbol: f.Symbol,
                    Message: f.Message)).ToList(),
                ReferencedDtsTypes: [.. info.IlScan.ReferencedDtsTypes],
                Error: info.IlScan.Error),
            ExternalTools: (info.Manifest.ExternalTools ?? []).Select(t => new SsisStudioPluginExternalToolDto(
                Name: t.Name,
                Command: t.Command,
                ProbeArgs: t.ProbeArgs is not null ? [.. t.ProbeArgs] : null,
                MinVersion: t.MinVersion)).ToList(),
            ExternalToolProbes: probes?.Select(ToToolProbeDto).ToList(),
            UiHints: info.Manifest.UiHints is null ? null : new SsisStudioPluginUiHintsDto(
                Category: info.Manifest.UiHints.Category,
                Icon: info.Manifest.UiHints.Icon,
                MonacoLanguage: info.Manifest.UiHints.MonacoLanguage),
            VerificationError: info.VerificationError);
    }

    public static SsisStudioExternalToolProbeDto ToToolProbeDto(ExternalToolProbeResult p) => new(
        Name: p.Name,
        Command: p.Command,
        Available: p.Available,
        Status: p.Status,
        DetectedVersion: p.DetectedVersion,
        MinVersion: p.MinVersion,
        MeetsMinVersion: p.MeetsMinVersion,
        ExitCode: p.ExitCode,
        OutputSnippet: p.OutputSnippet,
        Error: p.Error);

    public static PluginBundleStore CreateStore(string? storeRootOverride)
    {
        if (string.IsNullOrWhiteSpace(storeRootOverride))
        {
            return new PluginBundleStore();
        }
        SsisStudioLimits.RequireBounded(storeRootOverride, "storeRoot", SsisStudioLimits.MaxPathChars);
        return new PluginBundleStore(storeRootOverride);
    }

    public static string? ValidateOptionalWorkspaceRoot(string? workspaceRoot)
    {
        if (string.IsNullOrWhiteSpace(workspaceRoot)) return null;
        SsisStudioLimits.RequireBounded(workspaceRoot, "workspaceRoot", SsisStudioLimits.MaxPathChars);
        return SsisPathGuard.CanonicalizeRoot(workspaceRoot);
    }

    public static IReadOnlyCollection<string>? ValidateOptionalPublisherKeys(List<string>? keys)
    {
        if (keys is null || keys.Count == 0) return null;
        if (keys.Count > 32)
            throw new RequestException("INVALID_PARAMS", "trustedPublisherKeys exceeds maximum of 32 keys.");
        foreach (var k in keys)
        {
            SsisStudioLimits.RequireBounded(k, "trustedPublisherKeys[]", 256);
        }
        return keys;
    }
}

/// <summary>
/// Read-only plugin inventory handler (<c>ssisStudio.plugins.list</c>).
/// Safe in Restricted (Untrusted) Mode: inspects manifests, SHA-256 digests, lockfile pins, Ed25519 signatures,
/// and static <c>PEReader</c> IL scans without loading plugin DLLs or executing <c>externalTools</c> probes.
/// </summary>
internal sealed class ListPluginsHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.plugins.list";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioPluginsListArgs>(parameters, json);
        var workspaceRoot = SsisPluginDtoMapper.ValidateOptionalWorkspaceRoot(args.WorkspaceRoot);
        var trustedKeys = SsisPluginDtoMapper.ValidateOptionalPublisherKeys(args.TrustedPublisherKeys);
        var store = SsisPluginDtoMapper.CreateStore(args.StoreRoot);

        var installed = store.ListInstalledPlugins(workspaceRoot, trustedKeys);
        var dtos = installed.Select(p => SsisPluginDtoMapper.ToDto(p)).ToList();

        return Task.FromResult<object>(new SsisStudioPluginsListResult(
            StoreRoot: store.StoreRoot,
            CurrentOs: PluginManifestValidator.CurrentOsToken(),
            Plugins: dtos));
    }
}

/// <summary>
/// Workspace-Trust-gated plugin archive installer (<c>ssisStudio.plugins.install</c>).
/// Enforces archive hardening (slug validation, zero zip-slip, symlink rejection, decompression-bomb caps,
/// SHA-256 digest matching, optional Ed25519 signature check) before staging into <c>~/.varia/ssis-plugins</c>.
/// </summary>
internal sealed class InstallPluginHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.plugins.install";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioPluginsInstallArgs>(parameters, json);
        if (!args.WorkspaceTrusted)
        {
            throw new SsisCoreException(
                PluginErrorCodes.UntrustedWorkspace,
                "Cannot install SSIS plugin bundles in Restricted (Untrusted) Mode. Trust the workspace first.");
        }

        SsisStudioLimits.RequireBounded(args.ArchivePath, "archivePath", SsisStudioLimits.MaxPathChars);
        var workspaceRoot = SsisPluginDtoMapper.ValidateOptionalWorkspaceRoot(args.WorkspaceRoot);
        var trustedKeys = SsisPluginDtoMapper.ValidateOptionalPublisherKeys(args.TrustedPublisherKeys);
        var store = SsisPluginDtoMapper.CreateStore(args.StoreRoot);

        var installed = store.InstallFromArchive(
            archivePath: args.ArchivePath,
            workspaceTrusted: args.WorkspaceTrusted,
            workspaceRoot: workspaceRoot,
            pinToWorkspace: args.PinToWorkspace,
            trustedPublisherPublicKeysBase64: trustedKeys);

        return Task.FromResult<object>(new SsisStudioPluginsInstallResult(
            Plugin: SsisPluginDtoMapper.ToDto(installed)));
    }
}

/// <summary>
/// Removes an installed plugin version from <c>~/.varia/ssis-plugins</c> and unpins it from
/// workspace <c>.varia/plugins.lock.json</c> when <c>workspaceRoot</c> is provided (<c>ssisStudio.plugins.remove</c>).
/// </summary>
internal sealed class RemovePluginHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.plugins.remove";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioPluginsRemoveArgs>(parameters, json);
        if (!args.WorkspaceTrusted)
        {
            throw new SsisCoreException(
                PluginErrorCodes.UntrustedWorkspace,
                "Cannot remove SSIS plugin bundles in Restricted (Untrusted) Mode. Trust the workspace first.");
        }
        SsisStudioLimits.RequireBounded(args.Id, "id", 64);
        SsisStudioLimits.RequireBounded(args.Version, "version", 64);
        var workspaceRoot = SsisPluginDtoMapper.ValidateOptionalWorkspaceRoot(args.WorkspaceRoot);
        var store = SsisPluginDtoMapper.CreateStore(args.StoreRoot);

        var removed = store.RemovePlugin(args.Id, args.Version, workspaceRoot, args.WorkspaceTrusted);
        return Task.FromResult<object>(new SsisStudioPluginsRemoveResult(
            Id: args.Id,
            Version: args.Version,
            Removed: removed));
    }
}

/// <summary>
/// Workspace-Trust-gated SHA-256 lockfile pinning (<c>ssisStudio.plugins.pin</c>).
/// Writes the verified plugin's SHA-256 digests into workspace <c>.varia/plugins.lock.json</c>.
/// </summary>
internal sealed class PinPluginHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.plugins.pin";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioPluginsPinArgs>(parameters, json);
        if (!args.WorkspaceTrusted)
        {
            throw new SsisCoreException(
                PluginErrorCodes.UntrustedWorkspace,
                "Cannot pin plugins to .varia/plugins.lock.json in Restricted (Untrusted) Mode.");
        }

        SsisStudioLimits.RequireBounded(args.WorkspaceRoot, "workspaceRoot", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.Id, "id", 64);
        SsisStudioLimits.RequireBounded(args.Version, "version", 64);
        var workspaceRoot = SsisPathGuard.CanonicalizeRoot(args.WorkspaceRoot);
        var store = SsisPluginDtoMapper.CreateStore(args.StoreRoot);

        store.PinInstalledPlugin(workspaceRoot, args.Id, args.Version, args.WorkspaceTrusted);
        var verified = store.VerifyInstalledPlugin(args.Id, args.Version, workspaceRoot);
        return Task.FromResult<object>(new SsisStudioPluginsPinResult(
            Plugin: SsisPluginDtoMapper.ToDto(verified)));
    }
}

/// <summary>
/// Workspace-Trust-gated external CLI tool prober (<c>ssisStudio.plugins.probeTools</c>).
/// Refuses execution when <c>workspaceTrusted</c> is false; otherwise probes declared <c>externalTools</c>
/// for one plugin or all installed plugins via safe <c>ProcessStartInfo</c> (<c>UseShellExecute = false</c>,
/// <c>ArgumentList</c>, bounded timeout + process-tree kill).
/// </summary>
internal sealed class ProbePluginToolsHandler : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.plugins.probeTools";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioPluginsProbeToolsArgs>(parameters, json);
        if (!args.WorkspaceTrusted)
        {
            throw new SsisCoreException(
                PluginErrorCodes.UntrustedWorkspace,
                "External tool probes are blocked in Restricted (Untrusted) Mode. Trust the workspace first.");
        }

        if (args.Id is not null) SsisStudioLimits.RequireBounded(args.Id, "id", 64);
        if (args.Version is not null) SsisStudioLimits.RequireBounded(args.Version, "version", 64);
        var workspaceRoot = SsisPluginDtoMapper.ValidateOptionalWorkspaceRoot(args.WorkspaceRoot);
        var store = SsisPluginDtoMapper.CreateStore(args.StoreRoot);
        var timeoutMs = args.TimeoutMs ?? ExternalToolProber.DefaultTimeoutMs;

        var singleTarget = !string.IsNullOrWhiteSpace(args.Id) && !string.IsNullOrWhiteSpace(args.Version);
        var targets = new List<InstalledPluginInfo>();
        if (singleTarget)
        {
            targets.Add(store.VerifyInstalledPlugin(args.Id!, args.Version!, workspaceRoot));
        }
        else
        {
            targets.AddRange(store.ListInstalledPlugins(workspaceRoot));
        }

        var results = new List<SsisStudioPluginToolProbeGroupDto>(targets.Count);
        foreach (var plugin in targets)
        {
            token.ThrowIfCancellationRequested();
            var tools = plugin.Manifest.ExternalTools ?? [];

            var integrityBad = !string.Equals(plugin.IntegrityStatus, "verified", StringComparison.Ordinal);
            var pinTampered = string.Equals(plugin.PinStatus, "tampered", StringComparison.Ordinal);
            var sigInvalid = string.Equals(plugin.SignatureStatus, "invalid", StringComparison.Ordinal);
            if (integrityBad || pinTampered || sigInvalid)
            {
                var reason = plugin.VerificationError
                    ?? (sigInvalid
                        ? $"Plugin '{plugin.Manifest.Id}@{plugin.Manifest.Version}' has an invalid signature; external tool probes are blocked."
                        : $"Plugin '{plugin.Manifest.Id}@{plugin.Manifest.Version}' failed integrity or lockfile verification; external tool probes are blocked.");
                if (singleTarget)
                {
                    throw new SsisCoreException(
                        sigInvalid ? PluginErrorCodes.SignatureInvalid : PluginErrorCodes.DigestMismatch,
                        reason);
                }

                results.Add(new SsisStudioPluginToolProbeGroupDto(
                    Id: plugin.Manifest.Id,
                    Version: plugin.Manifest.Version,
                    Tools: tools.Select(t => new SsisStudioExternalToolProbeDto(
                        Name: t.Name,
                        Command: t.Command,
                        Available: false,
                        Status: "blockedUnverified",
                        DetectedVersion: null,
                        MinVersion: t.MinVersion,
                        MeetsMinVersion: null,
                        ExitCode: null,
                        OutputSnippet: null,
                        Error: reason)).ToList()));
                continue;
            }

            var probed = tools.Count > 0
                ? await ExternalToolProber.ProbeAllAsync(tools, args.WorkspaceTrusted, timeoutMs, token).ConfigureAwait(false)
                : [];
            results.Add(new SsisStudioPluginToolProbeGroupDto(
                Id: plugin.Manifest.Id,
                Version: plugin.Manifest.Version,
                Tools: probed.Select(SsisPluginDtoMapper.ToToolProbeDto).ToList()));
        }

        return new SsisStudioPluginsProbeToolsResult(Results: results);
    }
}
