using System.Security.Cryptography;
using System.Text;
using System.Xml.Linq;
using Varia.Ssis.Core.Diff;
using Varia.Ssis.Core.Scripts;

namespace Varia.Ssis.Core.Blueprints;

public static class BlueprintUpdateStatuses
{
    public const string UpToDate = "upToDate";
    public const string UpdateAvailable = "updateAvailable";
    public const string MissingBlueprint = "missingBlueprint";
}

public sealed record BlueprintInstanceUpdateInfo(
    string PackagePath,
    string PackageName,
    string InstanceId,
    string BlueprintName,
    string Kind,
    string Status,
    string InstalledVersion,
    string? LatestVersion,
    string? InstalledContentHash,
    string? LatestContentHash,
    bool HasLocalEdits,
    string? NamePrefix,
    IReadOnlyDictionary<string, string> SlotBindings,
    IReadOnlyList<string> MemberIds,
    BlueprintSlots MissingRequiredSlots,
    BlueprintSlots? LatestSlots = null);

public sealed class BlueprintReapplyOptions
{
    public Dictionary<string, BlueprintConnectionBinding> ConnectionBindingOverrides { get; init; } = new(StringComparer.OrdinalIgnoreCase);
    public Dictionary<string, string> ParameterBindingOverrides { get; init; } = new(StringComparer.OrdinalIgnoreCase);
    public Dictionary<string, string> VariableBindingOverrides { get; init; } = new(StringComparer.OrdinalIgnoreCase);
    public Dictionary<string, BlueprintInputColumnBinding> InputColumnBindingOverrides { get; init; } = new(StringComparer.OrdinalIgnoreCase);
    public string? NamePrefixOverride { get; init; }
    public SsisTargetServerVersion TargetServerVersion { get; init; } = SsisTargetServerVersion.SqlServer2022;
    public IReadOnlyList<ConnectionManagerDocument>? ProjectConnectionManagers { get; init; }
    public Func<Guid>? GuidFactory { get; init; }
}

public sealed record BlueprintReapplyPreviewResult(
    string InstanceId,
    string BlueprintName,
    string Kind,
    string InstalledVersion,
    string LatestVersion,
    bool HasLocalEdits,
    bool CanApply,
    IReadOnlyList<string> Warnings,
    BlueprintSlots MissingRequiredSlots,
    IReadOnlyDictionary<string, string> PreservedSlotBindings,
    SemanticDiffResult SemanticDiff,
    IReadOnlyList<string> UpdatedMemberIds,
    string UpdatedContentHash,
    string UpdatedInstanceSnapshotHash);

public sealed record BlueprintReapplyApplyResult(
    DtsxPackage UpdatedPackage,
    VariaLayoutSidecar UpdatedSidecar,
    BlueprintReapplyPreviewResult Summary);

/// <summary>
/// Opt-in Blueprint update checker, in-memory zero-disk-write Semantic Diff previewer, and re-apply engine.
/// Never auto-applies updates silently: callers inspect <see cref="CheckPackageUpdates"/>, preview via
/// <see cref="PreviewReapply"/> (strictly in-memory), and explicitly confirm via <see cref="ReapplyInMemory"/>.
/// </summary>
public static class BlueprintUpdater
{
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    public static string ComputeControlFlowInstanceSnapshotHash(DtsxPackage package, IReadOnlyCollection<string>? memberIds) =>
        ComputeControlFlowInstanceSnapshotHash(package, memberIds, SnapshotForm.Canonical);

    internal static string ComputeControlFlowInstanceSnapshotHash(DtsxPackage package, IReadOnlyCollection<string>? memberIds, SnapshotForm form)
    {
        ArgumentNullException.ThrowIfNull(package);
        if (memberIds is null || memberIds.Count == 0)
        {
            return HashText("CF_EMPTY");
        }

        var memberSet = new HashSet<string>(memberIds, StringComparer.OrdinalIgnoreCase);
        var (scopeExecs, scopeConstraints, _) = FindControlFlowMemberScope(package, memberSet);
        if (scopeExecs is null)
        {
            return HashText("CF_MISSING");
        }

        var matchedExecs = scopeExecs
            .Where(e => MatchesExecutableId(e, memberSet))
            .OrderBy(e => e.RefId, StringComparer.OrdinalIgnoreCase)
            .ThenBy(e => e.DtsId, StringComparer.OrdinalIgnoreCase)
            .ToList();

        var matchedKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var e in matchedExecs)
        {
            if (!string.IsNullOrWhiteSpace(e.DtsId)) matchedKeys.Add(e.DtsId);
            if (!string.IsNullOrWhiteSpace(e.RefId)) matchedKeys.Add(e.RefId);
            matchedKeys.Add(e.ObjectName);
        }

        var internalConstraints = (scopeConstraints ?? [])
            .Where(pc => matchedKeys.Contains(pc.From) && matchedKeys.Contains(pc.To))
            .OrderBy(pc => pc.From, StringComparer.OrdinalIgnoreCase)
            .ThenBy(pc => pc.To, StringComparer.OrdinalIgnoreCase)
            .ThenBy(pc => pc.ObjectName, StringComparer.OrdinalIgnoreCase)
            .ToList();

        var sb = new StringBuilder();
        sb.Append("CF_SNAPSHOT_V1\n");
        foreach (var exec in matchedExecs)
        {
            var el = DtsxSerializer.WriteExecutable(exec, stripSensitive: true);
            sb.Append(Normalize(el, form).ToString(SaveOptions.DisableFormatting).Replace("\r\n", "\n")).Append('\n');
        }
        if (internalConstraints.Count > 0)
        {
            var pcsEl = DtsxSerializer.WritePrecedenceConstraints(internalConstraints);
            sb.Append("CONSTRAINTS\n");
            sb.Append(Normalize(pcsEl, form).ToString(SaveOptions.DisableFormatting).Replace("\r\n", "\n")).Append('\n');
        }

        return HashText(sb.ToString());
    }

    /// <summary>How much of the XML's spelling a snapshot hash keeps. New hashes are canonical; the others match older sidecars.</summary>
    internal enum SnapshotForm
    {
        Canonical,
        KeepIndentation,
        AsWritten,
    }

    /// <summary>
    /// Saving indents embedded XML, and the designer's trip through XML text declares the default namespace again on elements
    /// that already have it. Neither changes the content, so neither may change the hash.
    /// </summary>
    private static XElement Normalize(XElement root, SnapshotForm form)
    {
        if (form == SnapshotForm.AsWritten) return root;
        root.DescendantsAndSelf()
            .Attributes("xmlns")
            .Where(a => a.Value.Length == 0 || a.Value == SsisNamespaces.Dts.NamespaceName)
            .Remove();
        if (form == SnapshotForm.Canonical)
        {
            root.DescendantNodes()
                .OfType<XText>()
                .Where(t => t is not XCData && string.IsNullOrWhiteSpace(t.Value) && t.Parent!.HasElements)
                .Remove();
        }
        return root;
    }

    private static (string CurrentHash, bool HasLocalEdits) CompareSnapshot(DtsxPackage package, VariaBlueprintInstanceRef instance)
    {
        string Compute(SnapshotForm form) => string.Equals(instance.Kind, BlueprintKinds.DataFlow, StringComparison.Ordinal)
            ? ComputeDataFlowInstanceSnapshotHash(package, instance.MemberIds, form)
            : ComputeControlFlowInstanceSnapshotHash(package, instance.MemberIds, form);
        bool Matches(string hash) => string.Equals(hash, instance.InstanceSnapshotHash, StringComparison.OrdinalIgnoreCase);
        var current = Compute(SnapshotForm.Canonical);
        var hasLocalEdits = !string.IsNullOrWhiteSpace(instance.InstanceSnapshotHash)
            && !Matches(current)
            && !Matches(Compute(SnapshotForm.KeepIndentation))
            && !Matches(Compute(SnapshotForm.AsWritten));
        return (current, hasLocalEdits);
    }

    public static string ComputeDataFlowInstanceSnapshotHash(DtsxPackage package, IReadOnlyCollection<string>? memberIds) =>
        ComputeDataFlowInstanceSnapshotHash(package, memberIds, SnapshotForm.Canonical);

    internal static string ComputeDataFlowInstanceSnapshotHash(DtsxPackage package, IReadOnlyCollection<string>? memberIds, SnapshotForm form)
    {
        ArgumentNullException.ThrowIfNull(package);
        if (memberIds is null || memberIds.Count == 0)
        {
            return HashText("DF_EMPTY");
        }

        var memberSet = new HashSet<string>(memberIds, StringComparer.OrdinalIgnoreCase);
        var dfTask = FindDataFlowTaskForMembers(package.Executables, memberSet);
        return dfTask is null
            ? HashText("DF_MISSING")
            : ComputeDataFlowInstanceSnapshotHash(dfTask, memberIds, form);
    }

    public static string ComputeDataFlowInstanceSnapshotHash(DtsxExecutable dataFlowTask, IReadOnlyCollection<string>? memberIds) =>
        ComputeDataFlowInstanceSnapshotHash(dataFlowTask, memberIds, SnapshotForm.Canonical);

    private static string ComputeDataFlowInstanceSnapshotHash(DtsxExecutable dataFlowTask, IReadOnlyCollection<string>? memberIds, SnapshotForm form)
    {
        ArgumentNullException.ThrowIfNull(dataFlowTask);
        if (dataFlowTask.DataFlow is null || memberIds is null || memberIds.Count == 0)
        {
            return HashText("DF_EMPTY");
        }

        var memberSet = new HashSet<string>(memberIds, StringComparer.OrdinalIgnoreCase);
        var matchedComps = dataFlowTask.DataFlow.Components
            .Where(c => MatchesComponentId(c, memberSet))
            .OrderBy(c => c.RefId, StringComparer.OrdinalIgnoreCase)
            .ThenBy(c => c.Id, StringComparer.OrdinalIgnoreCase)
            .ToList();

        if (matchedComps.Count == 0)
        {
            return HashText("DF_MISSING");
        }

        var outputIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var inputIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var comp in matchedComps)
        {
            foreach (var o in comp.Outputs)
            {
                if (!string.IsNullOrWhiteSpace(o.Id)) outputIds.Add(o.Id);
                if (!string.IsNullOrWhiteSpace(o.RefId)) outputIds.Add(o.RefId);
            }
            foreach (var i in comp.Inputs)
            {
                if (!string.IsNullOrWhiteSpace(i.Id)) inputIds.Add(i.Id);
                if (!string.IsNullOrWhiteSpace(i.RefId)) inputIds.Add(i.RefId);
            }
        }

        var internalPaths = dataFlowTask.DataFlow.Paths
            .Where(p => outputIds.Contains(p.StartId) && inputIds.Contains(p.EndId))
            .OrderBy(p => p.StartId, StringComparer.OrdinalIgnoreCase)
            .ThenBy(p => p.EndId, StringComparer.OrdinalIgnoreCase)
            .ThenBy(p => p.Name, StringComparer.OrdinalIgnoreCase)
            .ToList();

        var snapshotPipeline = new DtsxDataFlowPipeline
        {
            Version = dataFlowTask.DataFlow.Version ?? "1",
            Components = matchedComps,
            Paths = internalPaths,
        };
        var el = Normalize(snapshotPipeline.ToElement(stripSensitive: true), form);
        return HashText("DF_SNAPSHOT_V1\n" + el.ToString(SaveOptions.DisableFormatting).Replace("\r\n", "\n"));
    }

    public static IReadOnlyList<BlueprintInstanceUpdateInfo> CheckPackageUpdates(
        string solutionRoot,
        string packagePath,
        DtsxPackage package,
        VariaLayoutSidecar? sidecar,
        string? blueprintNameFilter = null,
        IReadOnlyList<ConnectionManagerDocument>? projectConnectionManagers = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(solutionRoot);
        ArgumentNullException.ThrowIfNull(package);

        if (sidecar?.BlueprintInstances is null || sidecar.BlueprintInstances.Count == 0)
        {
            return [];
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var bpCache = new Dictionary<string, BlueprintPackage?>(StringComparer.OrdinalIgnoreCase);
        var results = new List<BlueprintInstanceUpdateInfo>();

        foreach (var (instanceId, instRef) in sidecar.BlueprintInstances)
        {
            if (!string.IsNullOrWhiteSpace(blueprintNameFilter)
                && !string.Equals(instRef.BlueprintName, blueprintNameFilter.Trim(), StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            if (!bpCache.TryGetValue(instRef.BlueprintName, out var latestBp))
            {
                try
                {
                    latestBp = BlueprintStore.LoadBlueprint(canonicalRoot, instRef.BlueprintName);
                }
                catch (SsisCoreException)
                {
                    latestBp = null;
                }
                bpCache[instRef.BlueprintName] = latestBp;
            }

            var (_, hasLocalEdits) = CompareSnapshot(package, instRef);

            var slotBindings = instRef.SlotBindings is null
                ? new Dictionary<string, string>(StringComparer.Ordinal)
                : new Dictionary<string, string>(instRef.SlotBindings, StringComparer.Ordinal);
            var memberIds = instRef.MemberIds?.ToList() ?? [];

            if (latestBp is null)
            {
                results.Add(new BlueprintInstanceUpdateInfo(
                    PackagePath: packagePath,
                    PackageName: package.ObjectName,
                    InstanceId: instanceId,
                    BlueprintName: instRef.BlueprintName,
                    Kind: instRef.Kind,
                    Status: BlueprintUpdateStatuses.MissingBlueprint,
                    InstalledVersion: instRef.BlueprintVersion,
                    LatestVersion: null,
                    InstalledContentHash: instRef.ContentHash,
                    LatestContentHash: null,
                    HasLocalEdits: hasLocalEdits,
                    NamePrefix: instRef.NamePrefix,
                    SlotBindings: slotBindings,
                    MemberIds: memberIds,
                    MissingRequiredSlots: new BlueprintSlots(),
                    LatestSlots: null));
                continue;
            }

            var latestHash = latestBp.Manifest.ContentHash ?? BlueprintStore.ComputeContentHash(latestBp);
            var versionChanged = !string.Equals(instRef.BlueprintVersion, latestBp.Manifest.Version, StringComparison.Ordinal);
            var hashChanged = !string.IsNullOrWhiteSpace(instRef.ContentHash)
                && !string.Equals(instRef.ContentHash, latestHash, StringComparison.OrdinalIgnoreCase);
            var isOutdated = versionChanged || hashChanged;

            var missingSlots = ComputeMissingRequiredSlots(
                latestBp.Manifest,
                package,
                instRef,
                options: null,
                projectConnectionManagers);

            results.Add(new BlueprintInstanceUpdateInfo(
                PackagePath: packagePath,
                PackageName: package.ObjectName,
                InstanceId: instanceId,
                BlueprintName: instRef.BlueprintName,
                Kind: instRef.Kind,
                Status: isOutdated ? BlueprintUpdateStatuses.UpdateAvailable : BlueprintUpdateStatuses.UpToDate,
                InstalledVersion: instRef.BlueprintVersion,
                LatestVersion: latestBp.Manifest.Version,
                InstalledContentHash: instRef.ContentHash,
                LatestContentHash: latestHash,
                HasLocalEdits: hasLocalEdits,
                NamePrefix: instRef.NamePrefix,
                SlotBindings: slotBindings,
                MemberIds: memberIds,
                MissingRequiredSlots: missingSlots,
                LatestSlots: latestBp.Manifest.Slots));
        }

        return results;
    }

    /// <summary>
    /// Strictly in-memory preview (ZERO disk writes!). Clones <paramref name="package"/> and <paramref name="sidecar"/>,
    /// replaces the instance members while preserving external constraints/paths and slot bindings, expands the latest
    /// blueprint, and diffs before/after XML through <see cref="SsisSemanticDiffEngine"/>.
    /// </summary>
    public static BlueprintReapplyPreviewResult PreviewReapply(
        string solutionRoot,
        DtsxPackage package,
        VariaLayoutSidecar sidecar,
        string instanceId,
        BlueprintReapplyOptions? options = null,
        string? relativePath = null,
        ComponentHintsConfig? hints = null)
    {
        var executed = ExecuteReapplyCore(
            solutionRoot,
            package,
            sidecar,
            instanceId,
            options ?? new BlueprintReapplyOptions(),
            relativePath,
            hints,
            isDryRunPreview: true);
        return executed.Summary;
    }

    /// <summary>
    /// Applies the confirmed blueprint update to a cloned <see cref="DtsxPackage"/> and <see cref="VariaLayoutSidecar"/>,
    /// throwing if any required slot is still unbound. Callers atomically persist the returned package and sidecar.
    /// </summary>
    public static BlueprintReapplyApplyResult ReapplyInMemory(
        string solutionRoot,
        DtsxPackage package,
        VariaLayoutSidecar sidecar,
        string instanceId,
        BlueprintReapplyOptions? options = null,
        string? relativePath = null,
        ComponentHintsConfig? hints = null)
    {
        var executed = ExecuteReapplyCore(
            solutionRoot,
            package,
            sidecar,
            instanceId,
            options ?? new BlueprintReapplyOptions(),
            relativePath,
            hints,
            isDryRunPreview: false);

        if (!executed.Summary.CanApply)
        {
            var missingNames = FormatMissingSlots(executed.Summary.MissingRequiredSlots);
            throw new SsisCoreException(
                SsisErrorCodes.InvalidFormat,
                $"Cannot re-apply blueprint '{executed.Summary.BlueprintName}': new required slot(s) must be bound ({missingNames}).");
        }

        return executed;
    }

    private static BlueprintReapplyApplyResult ExecuteReapplyCore(
        string solutionRoot,
        DtsxPackage package,
        VariaLayoutSidecar sidecar,
        string instanceId,
        BlueprintReapplyOptions options,
        string? relativePath,
        ComponentHintsConfig? hints,
        bool isDryRunPreview)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(solutionRoot);
        ArgumentNullException.ThrowIfNull(package);
        ArgumentNullException.ThrowIfNull(sidecar);
        ArgumentException.ThrowIfNullOrWhiteSpace(instanceId);

        if (sidecar.BlueprintInstances is null || !sidecar.BlueprintInstances.TryGetValue(instanceId, out var instRef))
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"Blueprint instance '{instanceId}' was not found in the package sidecar.");
        }

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(solutionRoot);
        var latestBp = BlueprintStore.LoadBlueprint(canonicalRoot, instRef.BlueprintName);
        if (!string.Equals(latestBp.Manifest.Kind, instRef.Kind, StringComparison.Ordinal))
        {
            throw new SsisCoreException(
                SsisErrorCodes.InvalidFormat,
                $"Blueprint '{instRef.BlueprintName}' changed kind from '{instRef.Kind}' to '{latestBp.Manifest.Kind}' and cannot be re-applied in place.");
        }

        var latestHash = latestBp.Manifest.ContentHash ?? BlueprintStore.ComputeContentHash(latestBp);
        var beforeXml = DtsxSerializer.Write(package, DtsxSaveMode.MixedTeam);
        var workingPkg = DtsxSerializer.Parse(beforeXml);
        var workingSidecar = VariaLayoutSerializer.ParseJson(VariaLayoutSerializer.WriteJson(sidecar));

        var (currentSnapshotHash, hasLocalEdits) = CompareSnapshot(workingPkg, instRef);

        var warnings = new List<string>();
        if (hasLocalEdits)
        {
            warnings.Add(
                $"Local edits detected in '{instRef.BlueprintName}' ({package.ObjectName}). Re-applying replaces these tasks/components with v{latestBp.Manifest.Version} while preserving external connections and slot bindings.");
        }

        var missingSlots = ComputeMissingRequiredSlots(
            latestBp.Manifest,
            workingPkg,
            instRef,
            options,
            options.ProjectConnectionManagers);

        var preservedSlotMap = BuildMergedPreservedSlotBindings(instRef, options);

        if (missingSlots.TotalCount > 0)
        {
            warnings.Add($"New required slot(s) added in v{latestBp.Manifest.Version} must be bound before re-applying: {FormatMissingSlots(missingSlots)}.");
            var emptyDiff = SsisSemanticDiffEngine.Compare(
                SemanticDiffFileKinds.Dtsx,
                beforeXml,
                beforeXml,
                relativePath: relativePath ?? $"{package.ObjectName}.dtsx",
                hints: hints);

            return new BlueprintReapplyApplyResult(
                UpdatedPackage: workingPkg,
                UpdatedSidecar: workingSidecar,
                Summary: new BlueprintReapplyPreviewResult(
                    InstanceId: instanceId,
                    BlueprintName: instRef.BlueprintName,
                    Kind: instRef.Kind,
                    InstalledVersion: instRef.BlueprintVersion,
                    LatestVersion: latestBp.Manifest.Version,
                    HasLocalEdits: hasLocalEdits,
                    CanApply: false,
                    Warnings: warnings,
                    MissingRequiredSlots: missingSlots,
                    PreservedSlotBindings: preservedSlotMap,
                    SemanticDiff: emptyDiff,
                    UpdatedMemberIds: instRef.MemberIds?.ToList() ?? [],
                    UpdatedContentHash: latestHash,
                    UpdatedInstanceSnapshotHash: currentSnapshotHash));
        }

        // During preview, pass solutionRoot: null so BlueprintInstantiator NEVER scaffolds script files to disk!
        var effectiveSolutionRoot = isDryRunPreview ? null : canonicalRoot;
        var effectiveNamePrefix = options.NamePrefixOverride ?? instRef.NamePrefix;

        List<string> updatedMemberIds;
        string updatedSnapshotHash;
        SortedDictionary<string, string>? finalSlotBindings;

        if (string.Equals(instRef.Kind, BlueprintKinds.ControlFlow, StringComparison.Ordinal))
        {
            (updatedMemberIds, updatedSnapshotHash, finalSlotBindings) = ReapplyControlFlowInMemory(
                workingPkg,
                workingSidecar,
                instanceId,
                instRef,
                latestBp,
                options,
                effectiveNamePrefix,
                effectiveSolutionRoot,
                warnings);
        }
        else
        {
            (updatedMemberIds, updatedSnapshotHash, finalSlotBindings) = ReapplyDataFlowInMemory(
                workingPkg,
                workingSidecar,
                instanceId,
                instRef,
                latestBp,
                options,
                effectiveNamePrefix,
                effectiveSolutionRoot,
                warnings);
        }

        workingSidecar.BlueprintInstances ??= new SortedDictionary<string, VariaBlueprintInstanceRef>(StringComparer.Ordinal);
        workingSidecar.BlueprintInstances[instanceId] = new VariaBlueprintInstanceRef(
            BlueprintName: latestBp.Manifest.Name,
            BlueprintVersion: latestBp.Manifest.Version,
            Kind: latestBp.Manifest.Kind,
            SlotBindings: finalSlotBindings is { Count: > 0 } ? finalSlotBindings : null,
            MemberIds: updatedMemberIds.Count > 0 ? updatedMemberIds : null,
            ContentHash: latestHash,
            InstanceSnapshotHash: updatedSnapshotHash,
            NamePrefix: string.IsNullOrWhiteSpace(effectiveNamePrefix) ? null : effectiveNamePrefix);

        var afterXml = DtsxSerializer.Write(workingPkg, DtsxSaveMode.MixedTeam);
        var semanticDiff = SsisSemanticDiffEngine.Compare(
            SemanticDiffFileKinds.Dtsx,
            beforeXml,
            afterXml,
            relativePath: relativePath ?? $"{package.ObjectName}.dtsx",
            hints: hints);

        var finalPreserved = finalSlotBindings is null
            ? new Dictionary<string, string>(StringComparer.Ordinal)
            : new Dictionary<string, string>(finalSlotBindings, StringComparer.Ordinal);

        return new BlueprintReapplyApplyResult(
            UpdatedPackage: workingPkg,
            UpdatedSidecar: workingSidecar,
            Summary: new BlueprintReapplyPreviewResult(
                InstanceId: instanceId,
                BlueprintName: latestBp.Manifest.Name,
                Kind: latestBp.Manifest.Kind,
                InstalledVersion: instRef.BlueprintVersion,
                LatestVersion: latestBp.Manifest.Version,
                HasLocalEdits: hasLocalEdits,
                CanApply: true,
                Warnings: warnings,
                MissingRequiredSlots: new BlueprintSlots(),
                PreservedSlotBindings: finalPreserved,
                SemanticDiff: semanticDiff,
                UpdatedMemberIds: updatedMemberIds,
                UpdatedContentHash: latestHash,
                UpdatedInstanceSnapshotHash: updatedSnapshotHash));
    }

    private static (List<string> MemberIds, string SnapshotHash, SortedDictionary<string, string>? SlotBindings)
        ReapplyControlFlowInMemory(
            DtsxPackage workingPkg,
            VariaLayoutSidecar workingSidecar,
            string instanceId,
            VariaBlueprintInstanceRef instRef,
            BlueprintPackage latestBp,
            BlueprintReapplyOptions options,
            string? effectiveNamePrefix,
            string? effectiveSolutionRoot,
            List<string> warnings)
    {
        var memberSet = new HashSet<string>(instRef.MemberIds ?? [], StringComparer.OrdinalIgnoreCase);
        var (scopeExecs, scopeConstraints, targetContainer) = FindControlFlowMemberScope(workingPkg, memberSet);
        if (scopeExecs is null || scopeConstraints is null)
        {
            scopeExecs = workingPkg.Executables;
            scopeConstraints = workingPkg.PrecedenceConstraints;
            targetContainer = null;
            warnings.Add("Original blueprint tasks were not found in the package; inserting updated blueprint at the package root.");
        }

        var oldMembers = scopeExecs.Where(e => MatchesExecutableId(e, memberSet)).ToList();
        var oldMemberLookup = new Dictionary<string, DtsxExecutable>(StringComparer.OrdinalIgnoreCase);
        var oldRefToOldDtsId = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var oldAllDtsIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var oldAllRefIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var m in oldMembers)
        {
            if (!string.IsNullOrWhiteSpace(m.DtsId)) oldMemberLookup[m.DtsId] = m;
            if (!string.IsNullOrWhiteSpace(m.RefId)) oldMemberLookup[m.RefId] = m;
            oldMemberLookup.TryAdd(m.ObjectName, m);
            CollectExecutableIdsRecursive(m, oldRefToOldDtsId, oldAllDtsIds, oldAllRefIds);
        }

        // Compute anchor drop position from existing sidecar layout nodes.
        double dropX = 0;
        double dropY = 0;
        var foundGeom = false;
        foreach (var refId in oldAllRefIds)
        {
            if (workingSidecar.ControlFlow.Nodes.TryGetValue(refId, out var geom))
            {
                if (!foundGeom)
                {
                    dropX = geom.X;
                    dropY = geom.Y;
                    foundGeom = true;
                }
                else
                {
                    dropX = Math.Min(dropX, geom.X);
                    dropY = Math.Min(dropY, geom.Y);
                }
            }
        }

        // Capture external incoming & outgoing precedence constraints before removing old members.
        var incomingExternal = new List<(DtsxPrecedenceConstraint Constraint, DtsxExecutable OldTarget, bool EndpointUsedGuid)>();
        var outgoingExternal = new List<(DtsxPrecedenceConstraint Constraint, DtsxExecutable OldSource, bool EndpointUsedGuid)>();
        var constraintsToRemove = new List<DtsxPrecedenceConstraint>();

        foreach (var pc in scopeConstraints)
        {
            var fromIsMember = oldMemberLookup.TryGetValue(pc.From, out var fromExec);
            var toIsMember = oldMemberLookup.TryGetValue(pc.To, out var toExec);
            if (fromIsMember && toIsMember)
            {
                constraintsToRemove.Add(pc);
            }
            else if (!fromIsMember && toIsMember && toExec is not null)
            {
                var usedGuid = pc.To.StartsWith('{') && pc.To.EndsWith('}');
                incomingExternal.Add((pc, toExec, usedGuid));
            }
            else if (fromIsMember && !toIsMember && fromExec is not null)
            {
                var usedGuid = pc.From.StartsWith('{') && pc.From.EndsWith('}');
                outgoingExternal.Add((pc, fromExec, usedGuid));
            }
        }

        // Remove old members, old internal constraints, old layout nodes, and old script bindings.
        foreach (var m in oldMembers) scopeExecs.Remove(m);
        foreach (var pc in constraintsToRemove) scopeConstraints.Remove(pc);
        foreach (var refId in oldAllRefIds)
        {
            workingSidecar.ControlFlow.Nodes.Remove(refId);
            workingSidecar.Scripts.Remove(refId);
        }
        foreach (var dtsId in oldAllDtsIds) workingSidecar.Scripts.Remove(dtsId);
        foreach (var m in oldMembers) RemoveScriptBindingsRecursive(m, workingSidecar);
        workingSidecar.BlueprintInstances?.Remove(instanceId);

        var instOptions = BuildInstantiationOptions(
            latestBp.Manifest,
            workingPkg,
            instRef,
            options,
            dropX,
            dropY,
            effectiveNamePrefix,
            dataFlowTask: null);

        var expanded = BlueprintInstantiator.InstantiateControlFlow(
            workingPkg,
            latestBp,
            instOptions,
            workingSidecar,
            effectiveSolutionRoot,
            targetContainer);

        // Remove temporary new instanceId key (we preserve the original instanceId).
        workingSidecar.BlueprintInstances?.Remove(expanded.InstanceId);

        // Restore matching DTSIDs for executables/event handlers that existed at the same RefId so
        // SsisSemanticDiffEngine diffs them cleanly as Modified/Unchanged instead of Removed+Added!
        var newDtsToRestored = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var newExec in expanded.AddedExecutables)
        {
            RestoreControlFlowDtsIdsRecursive(newExec, oldRefToOldDtsId, newDtsToRestored, workingSidecar);
        }

        // If any added internal constraints referenced a remapped DTSID, update them.
        if (newDtsToRestored.Count > 0)
        {
            foreach (var pc in expanded.AddedConstraints)
            {
                if (newDtsToRestored.TryGetValue(pc.From, out var mappedFrom)) pc.From = mappedFrom;
                if (newDtsToRestored.TryGetValue(pc.To, out var mappedTo)) pc.To = mappedTo;
            }
        }

        // Re-wire external incoming & outgoing precedence constraints to matching newly expanded executables!
        foreach (var (pc, oldTarget, usedGuid) in incomingExternal)
        {
            var matched = MatchNewExecutable(oldTarget, oldMembers, expanded.AddedExecutables);
            if (matched is not null)
            {
                pc.To = usedGuid ? matched.DtsId : matched.RefId;
            }
            else
            {
                scopeConstraints.Remove(pc);
                warnings.Add($"External incoming precedence constraint '{pc.ObjectName}' was detached because target task '{oldTarget.ObjectName}' is not present in v{latestBp.Manifest.Version}.");
            }
        }

        foreach (var (pc, oldSource, usedGuid) in outgoingExternal)
        {
            var matched = MatchNewExecutable(oldSource, oldMembers, expanded.AddedExecutables);
            if (matched is not null)
            {
                pc.From = usedGuid ? matched.DtsId : matched.RefId;
            }
            else
            {
                scopeConstraints.Remove(pc);
                warnings.Add($"External outgoing precedence constraint '{pc.ObjectName}' was detached because source task '{oldSource.ObjectName}' is not present in v{latestBp.Manifest.Version}.");
            }
        }

        var updatedMemberIds = new List<string>();
        foreach (var newExec in expanded.AddedExecutables)
        {
            CollectMemberDtsIdsRecursive(newExec, updatedMemberIds);
        }

        var updatedSnapshotHash = ComputeControlFlowInstanceSnapshotHash(workingPkg, updatedMemberIds);
        return (updatedMemberIds, updatedSnapshotHash, expanded.InstanceRef.SlotBindings);
    }

    private static (List<string> MemberIds, string SnapshotHash, SortedDictionary<string, string>? SlotBindings)
        ReapplyDataFlowInMemory(
            DtsxPackage workingPkg,
            VariaLayoutSidecar workingSidecar,
            string instanceId,
            VariaBlueprintInstanceRef instRef,
            BlueprintPackage latestBp,
            BlueprintReapplyOptions options,
            string? effectiveNamePrefix,
            string? effectiveSolutionRoot,
            List<string> warnings)
    {
        var memberSet = new HashSet<string>(instRef.MemberIds ?? [], StringComparer.OrdinalIgnoreCase);
        var dfTask = FindDataFlowTaskForMembers(workingPkg.Executables, memberSet);
        if (dfTask is null || dfTask.DataFlow is null)
        {
            throw new SsisCoreException(
                SsisErrorCodes.InvalidFormat,
                $"Could not locate the host Data Flow Task for blueprint instance '{instanceId}'.");
        }

        var pipeline = dfTask.DataFlow;
        var oldMembers = pipeline.Components.Where(c => MatchesComponentId(c, memberSet)).ToList();
        var oldCompByInputId = new Dictionary<string, (DtsxPipelineComponent Comp, DtsxComponentInput Input)>(StringComparer.OrdinalIgnoreCase);
        var oldCompByOutputId = new Dictionary<string, (DtsxPipelineComponent Comp, DtsxComponentOutput Output)>(StringComparer.OrdinalIgnoreCase);
        var oldOutputColLineageMap = new Dictionary<string, (string CompRefId, string OutputName, string ColName)>(StringComparer.OrdinalIgnoreCase);

        foreach (var comp in oldMembers)
        {
            foreach (var inp in comp.Inputs)
            {
                if (!string.IsNullOrWhiteSpace(inp.Id)) oldCompByInputId[inp.Id] = (comp, inp);
                if (!string.IsNullOrWhiteSpace(inp.RefId)) oldCompByInputId[inp.RefId] = (comp, inp);
            }
            foreach (var output in comp.Outputs)
            {
                if (!string.IsNullOrWhiteSpace(output.Id)) oldCompByOutputId[output.Id] = (comp, output);
                if (!string.IsNullOrWhiteSpace(output.RefId)) oldCompByOutputId[output.RefId] = (comp, output);
                foreach (var col in output.OutputColumns)
                {
                    if (!string.IsNullOrWhiteSpace(col.LineageId))
                    {
                        oldOutputColLineageMap[col.LineageId.Trim()] = (comp.RefId, output.Name, col.Name);
                    }
                }
            }
        }

        // Compute anchor drop position from Data Flow sidecar layout nodes.
        var dfKey = !string.IsNullOrWhiteSpace(dfTask.RefId) ? dfTask.RefId : dfTask.DtsId;
        double dropX = 0;
        double dropY = 0;
        var foundGeom = false;
        if (workingSidecar.DataFlows.TryGetValue(dfKey, out var dfLayout))
        {
            foreach (var comp in oldMembers)
            {
                if (!string.IsNullOrWhiteSpace(comp.RefId) && dfLayout.Nodes.TryGetValue(comp.RefId, out var geom))
                {
                    if (!foundGeom)
                    {
                        dropX = geom.X;
                        dropY = geom.Y;
                        foundGeom = true;
                    }
                    else
                    {
                        dropX = Math.Min(dropX, geom.X);
                        dropY = Math.Min(dropY, geom.Y);
                    }
                }
            }
        }

        // Capture external incoming and outgoing paths before removing old components.
        var incomingExternal = new List<(DtsxPipelinePath Path, DtsxPipelineComponent OldComp, DtsxComponentInput OldInput)>();
        var outgoingExternal = new List<(DtsxPipelinePath Path, DtsxPipelineComponent OldComp, DtsxComponentOutput OldOutput)>();
        var pathsToRemove = new List<DtsxPipelinePath>();

        foreach (var path in pipeline.Paths)
        {
            var startIsMember = oldCompByOutputId.TryGetValue(path.StartId, out var startPair);
            var endIsMember = oldCompByInputId.TryGetValue(path.EndId, out var endPair);
            if (startIsMember && endIsMember)
            {
                pathsToRemove.Add(path);
            }
            else if (!startIsMember && endIsMember)
            {
                incomingExternal.Add((path, endPair.Comp, endPair.Input));
                pathsToRemove.Add(path);
            }
            else if (startIsMember && !endIsMember)
            {
                outgoingExternal.Add((path, startPair.Comp, startPair.Output));
                pathsToRemove.Add(path);
            }
        }

        // Build instantiation options BEFORE removing old members so upstream output columns are discoverable,
        // ignoring old member components when resolving upstream columns.
        var instOptions = BuildInstantiationOptions(
            latestBp.Manifest,
            workingPkg,
            instRef,
            options,
            dropX,
            dropY,
            effectiveNamePrefix,
            dataFlowTask: dfTask,
            excludedMemberIds: memberSet);

        // Remove old members, old paths, old layout nodes, and old script bindings.
        foreach (var comp in oldMembers)
        {
            pipeline.Components.Remove(comp);
            if (!string.IsNullOrWhiteSpace(comp.RefId))
            {
                dfLayout?.Nodes.Remove(comp.RefId);
                workingSidecar.Scripts.Remove(comp.RefId);
            }
            if (!string.IsNullOrWhiteSpace(comp.Id))
            {
                workingSidecar.Scripts.Remove(comp.Id);
            }
            if (ScriptComponentCodec.IsScriptComponent(comp)
                && ScriptComponentCodec.TryRead(comp, out var scProj)
                && !string.IsNullOrWhiteSpace(scProj.VstaProjectName))
            {
                workingSidecar.Scripts.Remove(scProj.VstaProjectName);
            }
        }
        foreach (var path in pathsToRemove) pipeline.Paths.Remove(path);
        workingSidecar.BlueprintInstances?.Remove(instanceId);

        var expanded = BlueprintInstantiator.InstantiateDataFlow(
            workingPkg,
            dfTask,
            latestBp,
            instOptions,
            workingSidecar,
            effectiveSolutionRoot);

        workingSidecar.BlueprintInstances?.Remove(expanded.InstanceId);

        // Re-attach any external incoming paths that were not already auto-wired by InstantiateDataFlow!
        foreach (var (oldPath, oldComp, oldInput) in incomingExternal)
        {
            var newComp = MatchNewComponent(oldComp, oldMembers, expanded.AddedComponents);
            if (newComp is null)
            {
                warnings.Add($"External incoming Data Flow path '{oldPath.Name}' was detached because component '{oldComp.Name}' is not present in v{latestBp.Manifest.Version}.");
                continue;
            }
            var newInput = newComp.Inputs.FirstOrDefault(i => i.Name.Equals(oldInput.Name, StringComparison.OrdinalIgnoreCase))
                ?? newComp.Inputs.FirstOrDefault();
            if (newInput is null)
            {
                warnings.Add($"External incoming Data Flow path '{oldPath.Name}' could not be re-attached because '{newComp.Name}' has no input.");
                continue;
            }
            var newEndId = IsNumericId(oldPath.StartId) && IsNumericId(newInput.Id)
                ? newInput.Id
                : (!string.IsNullOrWhiteSpace(newInput.RefId) ? newInput.RefId : newInput.Id);

            var alreadyWired = pipeline.Paths.Any(p =>
                p.StartId.Equals(oldPath.StartId, StringComparison.OrdinalIgnoreCase)
                && (p.EndId.Equals(newInput.Id, StringComparison.OrdinalIgnoreCase)
                    || p.EndId.Equals(newInput.RefId, StringComparison.OrdinalIgnoreCase)));
            if (!alreadyWired)
            {
                oldPath.EndId = newEndId;
                pipeline.Paths.Add(oldPath);
            }
        }

        // Re-attach external outgoing paths and remap downstream lineageIds for matched output columns (including renamed components)!
        var oldToNewLineageMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var oldMemberByRef = new Dictionary<string, DtsxPipelineComponent>(StringComparer.OrdinalIgnoreCase);
        foreach (var oldMember in oldMembers)
        {
            if (!string.IsNullOrWhiteSpace(oldMember.RefId))
            {
                oldMemberByRef.TryAdd(oldMember.RefId, oldMember);
            }
        }

        foreach (var (oldLid, (oldCompRef, oldOutName, oldColName)) in oldOutputColLineageMap)
        {
            DtsxPipelineComponent? matchedComp = null;
            if (oldMemberByRef.TryGetValue(oldCompRef, out var oldComp))
            {
                matchedComp = MatchNewComponent(oldComp, oldMembers, expanded.AddedComponents);
            }
            matchedComp ??= expanded.AddedComponents.FirstOrDefault(c => c.RefId.Equals(oldCompRef, StringComparison.OrdinalIgnoreCase));
            var matchedOut = matchedComp?.Outputs.FirstOrDefault(o => o.Name.Equals(oldOutName, StringComparison.OrdinalIgnoreCase))
                ?? matchedComp?.Outputs.FirstOrDefault(o => !o.IsErrorOut)
                ?? matchedComp?.Outputs.FirstOrDefault();
            var matchedCol = matchedOut?.OutputColumns.FirstOrDefault(col => col.Name.Equals(oldColName, StringComparison.OrdinalIgnoreCase));
            if (matchedCol is not null && !string.IsNullOrWhiteSpace(matchedCol.LineageId))
            {
                oldToNewLineageMap[oldLid] = matchedCol.LineageId.Trim();
            }
        }

        foreach (var (oldPath, oldComp, oldOutput) in outgoingExternal)
        {
            var newComp = MatchNewComponent(oldComp, oldMembers, expanded.AddedComponents);
            if (newComp is null)
            {
                warnings.Add($"External outgoing Data Flow path '{oldPath.Name}' was detached because component '{oldComp.Name}' is not present in v{latestBp.Manifest.Version}.");
                continue;
            }
            var newOutput = newComp.Outputs.FirstOrDefault(o => o.Name.Equals(oldOutput.Name, StringComparison.OrdinalIgnoreCase))
                ?? newComp.Outputs.FirstOrDefault(o => !o.IsErrorOut)
                ?? newComp.Outputs.FirstOrDefault();
            if (newOutput is null)
            {
                warnings.Add($"External outgoing Data Flow path '{oldPath.Name}' could not be re-attached because '{newComp.Name}' has no output.");
                continue;
            }
            var newStartId = IsNumericId(oldPath.EndId) && IsNumericId(newOutput.Id)
                ? newOutput.Id
                : (!string.IsNullOrWhiteSpace(newOutput.RefId) ? newOutput.RefId : newOutput.Id);
            oldPath.StartId = newStartId;
            pipeline.Paths.Add(oldPath);
        }

        if (oldToNewLineageMap.Count > 0)
        {
            var emptyRefRebind = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var newMemberRefs = new HashSet<string>(expanded.AddedComponents.Select(c => c.RefId), StringComparer.OrdinalIgnoreCase);
            foreach (var downstream in pipeline.Components)
            {
                if (newMemberRefs.Contains(downstream.RefId)) continue;
                foreach (var prop in downstream.Properties)
                {
                    BlueprintInstantiator.RemapComponentProperty(prop, oldToNewLineageMap, emptyRefRebind);
                }
                foreach (var inp in downstream.Inputs)
                {
                    foreach (var inCol in inp.InputColumns)
                    {
                        var lid = inCol.LineageId?.Trim();
                        if (!string.IsNullOrWhiteSpace(lid) && oldToNewLineageMap.TryGetValue(lid, out var remapped))
                        {
                            inCol.LineageId = remapped;
                        }
                        BlueprintInstantiator.RemapColumnUnknownElements(inCol.UnknownElements, oldToNewLineageMap, emptyRefRebind);
                    }
                    BlueprintInstantiator.RemapColumnUnknownElements(inp.UnknownElements, oldToNewLineageMap, emptyRefRebind);
                }
                foreach (var outp in downstream.Outputs)
                {
                    foreach (var outCol in outp.OutputColumns)
                    {
                        BlueprintInstantiator.RemapColumnUnknownElements(outCol.UnknownElements, oldToNewLineageMap, emptyRefRebind);
                    }
                    BlueprintInstantiator.RemapColumnUnknownElements(outp.UnknownElements, oldToNewLineageMap, emptyRefRebind);
                }
                BlueprintInstantiator.RemapColumnUnknownElements(downstream.UnknownElements, oldToNewLineageMap, emptyRefRebind);
            }
        }

        var updatedMemberIds = expanded.InstanceRef.MemberIds?.ToList() ?? [];
        var updatedSnapshotHash = ComputeDataFlowInstanceSnapshotHash(dfTask, updatedMemberIds);
        return (updatedMemberIds, updatedSnapshotHash, expanded.InstanceRef.SlotBindings);
    }

    private static BlueprintSlots ComputeMissingRequiredSlots(
        BlueprintManifest manifest,
        DtsxPackage package,
        VariaBlueprintInstanceRef instRef,
        BlueprintReapplyOptions? options,
        IReadOnlyList<ConnectionManagerDocument>? projectConnections)
    {
        var missingConns = new List<BlueprintConnectionSlot>();
        var missingParams = new List<BlueprintParameterSlot>();
        var missingVars = new List<BlueprintVariableSlot>();
        var missingCols = new List<BlueprintInputColumnSlot>();

        var connMap = ResolvePreservedConnectionBindings(package, instRef, options, projectConnections);
        foreach (var slot in manifest.Slots.Connections)
        {
            if (!slot.Required) continue;
            if (!connMap.TryGetValue(slot.Name, out var bound)
                || string.IsNullOrWhiteSpace(bound.ConnectionManagerId)
                || string.IsNullOrWhiteSpace(bound.ConnectionManagerRefId))
            {
                missingConns.Add(slot);
            }
        }

        var paramMap = ResolvePreservedStringBindings(instRef.SlotBindings, "parameter:", options?.ParameterBindingOverrides);
        foreach (var slot in manifest.Slots.Parameters)
        {
            if (!slot.Required) continue;
            var hasVal = (paramMap.TryGetValue(slot.Name, out var v1) && !string.IsNullOrWhiteSpace(v1))
                || (!string.IsNullOrWhiteSpace(slot.OriginalRef) && paramMap.TryGetValue(slot.OriginalRef.Trim(), out var v2) && !string.IsNullOrWhiteSpace(v2));
            if (!hasVal && string.IsNullOrWhiteSpace(slot.DefaultValue))
            {
                missingParams.Add(slot);
            }
        }

        var varMap = ResolvePreservedStringBindings(instRef.SlotBindings, "variable:", options?.VariableBindingOverrides);
        foreach (var slot in manifest.Slots.Variables)
        {
            if (!slot.Required) continue;
            if ((!varMap.TryGetValue(slot.Name, out var v) || string.IsNullOrWhiteSpace(v))
                && string.IsNullOrWhiteSpace(slot.DefaultValue))
            {
                missingVars.Add(slot);
            }
        }

        if (string.Equals(manifest.Kind, BlueprintKinds.DataFlow, StringComparison.Ordinal))
        {
            var memberSet = new HashSet<string>(instRef.MemberIds ?? [], StringComparer.OrdinalIgnoreCase);
            var dfTask = FindDataFlowTaskForMembers(package.Executables, memberSet);
            var colMap = ResolvePreservedInputColumnBindings(dfTask, instRef, options, memberSet);
            foreach (var slot in manifest.Slots.InputColumns)
            {
                if (!slot.Required) continue;
                if (!colMap.TryGetValue(slot.Name, out var bound) || string.IsNullOrWhiteSpace(bound.LineageId))
                {
                    missingCols.Add(slot);
                }
            }
        }

        return new BlueprintSlots
        {
            Connections = missingConns,
            Parameters = missingParams,
            Variables = missingVars,
            InputColumns = missingCols,
        };
    }

    private static BlueprintInstantiationOptions BuildInstantiationOptions(
        BlueprintManifest manifest,
        DtsxPackage package,
        VariaBlueprintInstanceRef instRef,
        BlueprintReapplyOptions options,
        double dropX,
        double dropY,
        string? namePrefix,
        DtsxExecutable? dataFlowTask,
        HashSet<string>? excludedMemberIds = null)
    {
        var connBindings = ResolvePreservedConnectionBindings(package, instRef, options, options.ProjectConnectionManagers);
        var paramBindings = ResolvePreservedStringBindings(instRef.SlotBindings, "parameter:", options.ParameterBindingOverrides);
        var varBindings = ResolvePreservedStringBindings(instRef.SlotBindings, "variable:", options.VariableBindingOverrides);
        var inputColBindings = string.Equals(manifest.Kind, BlueprintKinds.DataFlow, StringComparison.Ordinal)
            ? ResolvePreservedInputColumnBindings(dataFlowTask, instRef, options, excludedMemberIds)
            : new Dictionary<string, BlueprintInputColumnBinding>(StringComparer.OrdinalIgnoreCase);

        return new BlueprintInstantiationOptions
        {
            DropX = dropX,
            DropY = dropY,
            NamePrefix = namePrefix,
            ConnectionBindings = connBindings,
            ParameterBindings = paramBindings,
            VariableBindings = varBindings,
            InputColumnBindings = inputColBindings,
            TargetServerVersion = options.TargetServerVersion,
            GuidFactory = options.GuidFactory,
        };
    }

    private static Dictionary<string, BlueprintConnectionBinding> ResolvePreservedConnectionBindings(
        DtsxPackage package,
        VariaBlueprintInstanceRef instRef,
        BlueprintReapplyOptions? options,
        IReadOnlyList<ConnectionManagerDocument>? projectConnections)
    {
        var result = new Dictionary<string, BlueprintConnectionBinding>(StringComparer.OrdinalIgnoreCase);
        var allConns = new List<ConnectionManagerDocument>(package.ConnectionManagers);
        if (projectConnections is not null) allConns.AddRange(projectConnections);

        if (instRef.SlotBindings is not null)
        {
            foreach (var (key, val) in instRef.SlotBindings)
            {
                if (!key.StartsWith("connection:", StringComparison.Ordinal) || string.IsNullOrWhiteSpace(val)) continue;
                var slotName = key["connection:".Length..];
                var match = FindConnectionByRefOrName(allConns, val);
                if (match is not null)
                {
                    var refId = !string.IsNullOrWhiteSpace(match.RefId)
                        ? match.RefId
                        : val;
                    result[slotName] = new BlueprintConnectionBinding(match.DtsId, refId);
                }
                else if (instRef.SlotBindings.TryGetValue($"connectionId:{slotName}", out var savedId)
                    && !string.IsNullOrWhiteSpace(savedId))
                {
                    result[slotName] = new BlueprintConnectionBinding(savedId, val);
                }
            }
        }

        if (options?.ConnectionBindingOverrides is not null)
        {
            foreach (var (slot, binding) in options.ConnectionBindingOverrides)
            {
                result[slot] = binding;
            }
        }

        return result;
    }

    private static ConnectionManagerDocument? FindConnectionByRefOrName(
        List<ConnectionManagerDocument> conns,
        string refOrName)
    {
        var trimmed = refOrName.Trim();
        var exactRef = conns.FirstOrDefault(c =>
            (!string.IsNullOrWhiteSpace(c.RefId) && c.RefId.Equals(trimmed, StringComparison.OrdinalIgnoreCase))
            || (!string.IsNullOrWhiteSpace(c.DtsId) && c.DtsId.Equals(trimmed, StringComparison.OrdinalIgnoreCase)));
        if (exactRef is not null) return exactRef;

        var bracketOpen = trimmed.IndexOf('[');
        var bracketClose = trimmed.LastIndexOf(']');
        var displayName = bracketOpen >= 0 && bracketClose > bracketOpen + 1
            ? trimmed[(bracketOpen + 1)..bracketClose]
            : trimmed;

        return conns.FirstOrDefault(c => c.ObjectName.Equals(displayName, StringComparison.OrdinalIgnoreCase));
    }

    private static Dictionary<string, string> ResolvePreservedStringBindings(
        SortedDictionary<string, string>? slotBindings,
        string prefix,
        Dictionary<string, string>? overrides)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (slotBindings is not null)
        {
            foreach (var (key, val) in slotBindings)
            {
                if (key.StartsWith(prefix, StringComparison.Ordinal) && !string.IsNullOrWhiteSpace(val))
                {
                    result[key[prefix.Length..]] = val.Trim();
                }
            }
        }
        if (overrides is not null)
        {
            foreach (var (slot, val) in overrides)
            {
                if (!string.IsNullOrWhiteSpace(val))
                {
                    result[slot] = val.Trim();
                }
            }
        }
        return result;
    }

    private static Dictionary<string, BlueprintInputColumnBinding> ResolvePreservedInputColumnBindings(
        DtsxExecutable? dataFlowTask,
        VariaBlueprintInstanceRef instRef,
        BlueprintReapplyOptions? options,
        HashSet<string>? excludedMemberIds)
    {
        var result = new Dictionary<string, BlueprintInputColumnBinding>(StringComparer.OrdinalIgnoreCase);
        if (instRef.SlotBindings is not null && dataFlowTask?.DataFlow is not null)
        {
            // Index all upstream output columns from non-member components by LineageId.
            var upstreamByLineage = new Dictionary<string, BlueprintInputColumnBinding>(StringComparer.OrdinalIgnoreCase);
            foreach (var comp in dataFlowTask.DataFlow.Components)
            {
                if (excludedMemberIds is not null && MatchesComponentId(comp, excludedMemberIds)) continue;
                foreach (var output in comp.Outputs)
                {
                    var outId = !string.IsNullOrWhiteSpace(output.Id) ? output.Id : output.RefId;
                    foreach (var col in output.OutputColumns)
                    {
                        if (string.IsNullOrWhiteSpace(col.LineageId)) continue;
                        upstreamByLineage.TryAdd(
                            col.LineageId.Trim(),
                            new BlueprintInputColumnBinding(
                                UpstreamComponentId: !string.IsNullOrWhiteSpace(comp.Id) ? comp.Id : comp.RefId,
                                UpstreamOutputId: outId,
                                LineageId: col.LineageId.Trim(),
                                ColumnName: col.Name,
                                DataType: col.DataType,
                                Length: col.Length,
                                Precision: col.Precision,
                                Scale: col.Scale,
                                CodePage: col.CodePage));
                    }
                }
            }

            foreach (var (key, val) in instRef.SlotBindings)
            {
                if (!key.StartsWith("inputColumn:", StringComparison.Ordinal) || string.IsNullOrWhiteSpace(val)) continue;
                var slotName = key["inputColumn:".Length..];
                if (upstreamByLineage.TryGetValue(val.Trim(), out var resolved))
                {
                    result[slotName] = resolved;
                }
            }
        }

        if (options?.InputColumnBindingOverrides is not null)
        {
            foreach (var (slot, binding) in options.InputColumnBindingOverrides)
            {
                result[slot] = binding;
            }
        }

        return result;
    }

    private static Dictionary<string, string> BuildMergedPreservedSlotBindings(
        VariaBlueprintInstanceRef instRef,
        BlueprintReapplyOptions options)
    {
        var merged = instRef.SlotBindings is null
            ? new Dictionary<string, string>(StringComparer.Ordinal)
            : new Dictionary<string, string>(instRef.SlotBindings, StringComparer.Ordinal);
        foreach (var (slot, b) in options.ConnectionBindingOverrides)
        {
            merged[$"connection:{slot}"] = b.ConnectionManagerRefId;
        }
        foreach (var (slot, val) in options.ParameterBindingOverrides)
        {
            merged[$"parameter:{slot}"] = val;
        }
        foreach (var (slot, val) in options.VariableBindingOverrides)
        {
            merged[$"variable:{slot}"] = val;
        }
        foreach (var (slot, b) in options.InputColumnBindingOverrides)
        {
            merged[$"inputColumn:{slot}"] = b.LineageId;
        }
        return merged;
    }

    private static (List<DtsxExecutable>? Execs, List<DtsxPrecedenceConstraint>? Constraints, DtsxExecutable? Container)
        FindControlFlowMemberScope(DtsxPackage package, HashSet<string> memberSet)
    {
        if (package.Executables.Any(e => MatchesExecutableId(e, memberSet)))
        {
            return (package.Executables, package.PrecedenceConstraints, null);
        }
        return FindControlFlowMemberScopeRecursive(package.Executables, memberSet);
    }

    private static (List<DtsxExecutable>? Execs, List<DtsxPrecedenceConstraint>? Constraints, DtsxExecutable? Container)
        FindControlFlowMemberScopeRecursive(List<DtsxExecutable> containers, HashSet<string> memberSet)
    {
        foreach (var container in containers)
        {
            if (container.Executables.Any(e => MatchesExecutableId(e, memberSet)))
            {
                return (container.Executables, container.PrecedenceConstraints, container);
            }
            var nested = FindControlFlowMemberScopeRecursive(container.Executables, memberSet);
            if (nested.Execs is not null) return nested;
        }
        return (null, null, null);
    }

    private static DtsxExecutable? FindDataFlowTaskForMembers(List<DtsxExecutable> executables, HashSet<string> memberSet)
    {
        foreach (var exec in executables)
        {
            if (exec.DataFlow is not null && exec.DataFlow.Components.Any(c => MatchesComponentId(c, memberSet)))
            {
                return exec;
            }
            var nested = FindDataFlowTaskForMembers(exec.Executables, memberSet);
            if (nested is not null) return nested;
            foreach (var eh in exec.EventHandlers)
            {
                var ehNested = FindDataFlowTaskForMembers(eh.Executables, memberSet);
                if (ehNested is not null) return ehNested;
            }
        }
        return null;
    }

    private static bool MatchesExecutableId(DtsxExecutable exec, HashSet<string> ids) =>
        (!string.IsNullOrWhiteSpace(exec.DtsId) && ids.Contains(exec.DtsId))
        || (!string.IsNullOrWhiteSpace(exec.RefId) && ids.Contains(exec.RefId));

    private static bool MatchesComponentId(DtsxPipelineComponent comp, HashSet<string> ids) =>
        (!string.IsNullOrWhiteSpace(comp.RefId) && ids.Contains(comp.RefId))
        || (!string.IsNullOrWhiteSpace(comp.Id) && ids.Contains(comp.Id));

    private static void RemoveScriptBindingsRecursive(DtsxExecutable exec, VariaLayoutSidecar sidecar)
    {
        if (ScriptTaskProjectCodec.IsScriptTask(exec)
            && ScriptTaskProjectCodec.TryRead(exec, out var stProj)
            && !string.IsNullOrWhiteSpace(stProj.ProjectName))
        {
            sidecar.Scripts.Remove(stProj.ProjectName);
        }
        if (exec.DataFlow is not null)
        {
            foreach (var comp in exec.DataFlow.Components)
            {
                if (!string.IsNullOrWhiteSpace(comp.RefId))
                {
                    sidecar.Scripts.Remove(comp.RefId);
                }
                if (!string.IsNullOrWhiteSpace(comp.Id))
                {
                    sidecar.Scripts.Remove(comp.Id);
                }
                if (ScriptComponentCodec.IsScriptComponent(comp)
                    && ScriptComponentCodec.TryRead(comp, out var scProj)
                    && !string.IsNullOrWhiteSpace(scProj.VstaProjectName))
                {
                    sidecar.Scripts.Remove(scProj.VstaProjectName);
                }
            }
        }
        foreach (var child in exec.Executables)
        {
            RemoveScriptBindingsRecursive(child, sidecar);
        }
        foreach (var eh in exec.EventHandlers)
        {
            foreach (var ehChild in eh.Executables)
            {
                RemoveScriptBindingsRecursive(ehChild, sidecar);
            }
        }
    }

    private static void CollectExecutableIdsRecursive(
        DtsxExecutable exec,
        Dictionary<string, string> refToDtsId,
        HashSet<string> allDtsIds,
        HashSet<string> allRefIds)
    {
        if (!string.IsNullOrWhiteSpace(exec.DtsId)) allDtsIds.Add(exec.DtsId);
        if (!string.IsNullOrWhiteSpace(exec.RefId))
        {
            allRefIds.Add(exec.RefId);
            if (!string.IsNullOrWhiteSpace(exec.DtsId))
            {
                refToDtsId[exec.RefId] = exec.DtsId;
            }
        }
        foreach (var child in exec.Executables)
        {
            CollectExecutableIdsRecursive(child, refToDtsId, allDtsIds, allRefIds);
        }
        foreach (var eh in exec.EventHandlers)
        {
            if (!string.IsNullOrWhiteSpace(eh.DtsId)) allDtsIds.Add(eh.DtsId);
            if (!string.IsNullOrWhiteSpace(eh.RefId) && !string.IsNullOrWhiteSpace(eh.DtsId))
            {
                refToDtsId[eh.RefId] = eh.DtsId;
            }
            foreach (var ehChild in eh.Executables)
            {
                CollectExecutableIdsRecursive(ehChild, refToDtsId, allDtsIds, allRefIds);
            }
        }
    }

    private static void RestoreControlFlowDtsIdsRecursive(
        DtsxExecutable exec,
        Dictionary<string, string> oldRefToOldDtsId,
        Dictionary<string, string> newToRestored,
        VariaLayoutSidecar sidecar)
    {
        if (!string.IsNullOrWhiteSpace(exec.RefId)
            && oldRefToOldDtsId.TryGetValue(exec.RefId, out var oldDtsId)
            && !string.Equals(exec.DtsId, oldDtsId, StringComparison.OrdinalIgnoreCase))
        {
            var generatedId = exec.DtsId;
            exec.DtsId = oldDtsId;
            newToRestored[generatedId] = oldDtsId;
            if (sidecar.Scripts.Remove(generatedId, out var scriptBinding))
            {
                sidecar.Scripts[oldDtsId] = scriptBinding with { TargetId = oldDtsId };
            }
        }

        foreach (var child in exec.Executables)
        {
            RestoreControlFlowDtsIdsRecursive(child, oldRefToOldDtsId, newToRestored, sidecar);
        }
        foreach (var pc in exec.PrecedenceConstraints)
        {
            if (newToRestored.TryGetValue(pc.From, out var f)) pc.From = f;
            if (newToRestored.TryGetValue(pc.To, out var t)) pc.To = t;
        }
        foreach (var eh in exec.EventHandlers)
        {
            if (!string.IsNullOrWhiteSpace(eh.RefId)
                && oldRefToOldDtsId.TryGetValue(eh.RefId, out var oldEhDts)
                && !string.Equals(eh.DtsId, oldEhDts, StringComparison.OrdinalIgnoreCase))
            {
                newToRestored[eh.DtsId] = oldEhDts;
                eh.DtsId = oldEhDts;
            }
            foreach (var ehChild in eh.Executables)
            {
                RestoreControlFlowDtsIdsRecursive(ehChild, oldRefToOldDtsId, newToRestored, sidecar);
            }
            foreach (var pc in eh.PrecedenceConstraints)
            {
                if (newToRestored.TryGetValue(pc.From, out var f)) pc.From = f;
                if (newToRestored.TryGetValue(pc.To, out var t)) pc.To = t;
            }
        }
    }

    private static void CollectMemberDtsIdsRecursive(DtsxExecutable exec, List<string> memberIds)
    {
        if (!string.IsNullOrWhiteSpace(exec.DtsId)) memberIds.Add(exec.DtsId);
        foreach (var child in exec.Executables)
        {
            CollectMemberDtsIdsRecursive(child, memberIds);
        }
        foreach (var eh in exec.EventHandlers)
        {
            if (!string.IsNullOrWhiteSpace(eh.DtsId)) memberIds.Add(eh.DtsId);
            foreach (var ehChild in eh.Executables)
            {
                CollectMemberDtsIdsRecursive(ehChild, memberIds);
            }
        }
    }

    private static DtsxExecutable? MatchNewExecutable(
        DtsxExecutable oldExec,
        List<DtsxExecutable> oldMembers,
        IReadOnlyList<DtsxExecutable> newMembers)
    {
        var byRef = newMembers.FirstOrDefault(e =>
            !string.IsNullOrWhiteSpace(oldExec.RefId)
            && e.RefId.Equals(oldExec.RefId, StringComparison.OrdinalIgnoreCase));
        if (byRef is not null) return byRef;

        var byName = newMembers.FirstOrDefault(e => e.ObjectName.Equals(oldExec.ObjectName, StringComparison.OrdinalIgnoreCase));
        if (byName is not null) return byName;

        if (oldMembers.Count == 1 && newMembers.Count == 1)
        {
            return newMembers[0];
        }

        return null;
    }

    private static DtsxPipelineComponent? MatchNewComponent(
        DtsxPipelineComponent oldComp,
        List<DtsxPipelineComponent> oldMembers,
        IReadOnlyList<DtsxPipelineComponent> newMembers)
    {
        var byRef = newMembers.FirstOrDefault(c =>
            !string.IsNullOrWhiteSpace(oldComp.RefId)
            && c.RefId.Equals(oldComp.RefId, StringComparison.OrdinalIgnoreCase));
        if (byRef is not null) return byRef;

        var byName = newMembers.FirstOrDefault(c => c.Name.Equals(oldComp.Name, StringComparison.OrdinalIgnoreCase));
        if (byName is not null) return byName;

        if (oldMembers.Count == 1 && newMembers.Count == 1)
        {
            return newMembers[0];
        }

        return null;
    }

    private static bool IsNumericId(string? value) =>
        !string.IsNullOrWhiteSpace(value) && long.TryParse(value.Trim(), out _);

    private static string FormatMissingSlots(BlueprintSlots slots)
    {
        var names = new List<string>();
        foreach (var c in slots.Connections) names.Add($"connection:{c.Name}");
        foreach (var p in slots.Parameters) names.Add($"parameter:{p.Name}");
        foreach (var v in slots.Variables) names.Add($"variable:{v.Name}");
        foreach (var ic in slots.InputColumns) names.Add($"inputColumn:{ic.Name}");
        return string.Join(", ", names);
    }

    private static string HashText(string canonicalText)
    {
        var bytes = SHA256.HashData(Utf8NoBom.GetBytes(canonicalText));
        return Convert.ToHexStringLower(bytes);
    }
}
