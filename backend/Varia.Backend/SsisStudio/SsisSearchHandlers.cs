using System.Text.Json;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Search;

namespace Varia.Backend.SsisStudio;

internal static class SsisSearchSnapshotHelper
{
    public static (SsisSolutionSearchSnapshot Snapshot, bool FromCache) GetOrBuildSnapshot(
        SsisStudioWorkspaceState state,
        string sessionId,
        List<SsisStudioSearchProjectTargetDto>? projects,
        SsisStudioSearchStandaloneTargetDto? standalone,
        bool forceRefresh,
        CancellationToken token)
    {
        SsisStudioLimits.RequireBounded(sessionId, nameof(sessionId), SsisStudioLimits.MaxNameChars);

        var projectSources = new List<SsisSearchProjectSource>();
        if (projects is not null)
        {
            if (projects.Count > SsisSearchLimits.MaxTargetsPerRequest)
            {
                throw new RequestException("INVALID_PARAMS", $"Too many projects (maximum {SsisSearchLimits.MaxTargetsPerRequest}).");
            }

            foreach (var p in projects)
            {
                SsisStudioLimits.RequireBounded(p.ProjectKey, nameof(p.ProjectKey), SsisStudioLimits.MaxNameChars);
                SsisStudioLimits.RequireBounded(p.ProjectName, nameof(p.ProjectName), SsisStudioLimits.MaxNameChars);
                SsisStudioLimits.RequireBounded(p.RootPath, nameof(p.RootPath), SsisStudioLimits.MaxPathChars);
                SsisStudioLimits.RequireBounded(p.ProjectPath, nameof(p.ProjectPath), SsisStudioLimits.MaxPathChars);

                string? cachedPw = null;
                if (!p.Locked && !p.Unloaded && state.TryGetProjectPassword(sessionId, p.ProjectKey, out var pw) && !string.IsNullOrEmpty(pw))
                {
                    cachedPw = pw;
                }

                projectSources.Add(new SsisSearchProjectSource(
                    p.ProjectKey,
                    p.ProjectName,
                    p.RootPath,
                    p.ProjectPath,
                    cachedPw,
                    p.Locked,
                    p.Unloaded));
            }
        }

        SsisSearchStandaloneSource? standaloneSource = null;
        if (standalone is not null)
        {
            SsisStudioLimits.RequireBounded(standalone.RootPath, nameof(standalone.RootPath), SsisStudioLimits.MaxPathChars);
            SsisStudioLimits.RequireBounded(standalone.PackagePath, nameof(standalone.PackagePath), SsisStudioLimits.MaxPathChars);
            SsisStudioLimits.RequireBounded(standalone.PackageName, nameof(standalone.PackageName), SsisStudioLimits.MaxNameChars);
            if (!string.IsNullOrWhiteSpace(standalone.ProjectKey))
                SsisStudioLimits.RequireBounded(standalone.ProjectKey, nameof(standalone.ProjectKey), SsisStudioLimits.MaxNameChars);

            string? standalonePw = null;
            if (!standalone.Locked)
            {
                if (!string.IsNullOrWhiteSpace(standalone.ProjectKey)
                    && state.TryGetProjectPassword(sessionId, standalone.ProjectKey, out var byKey)
                    && !string.IsNullOrEmpty(byKey))
                {
                    standalonePw = byKey;
                }
                else if (state.TryGetProjectPassword(sessionId, standalone.PackagePath, out var byPath)
                    && !string.IsNullOrEmpty(byPath))
                {
                    standalonePw = byPath;
                }
                else if (SsisPathGuard.TryResolveContainedPath(standalone.RootPath, standalone.PackagePath, out var resolvedStandalone, out _)
                    && state.TryGetProjectPassword(sessionId, resolvedStandalone, out var byResolved)
                    && !string.IsNullOrEmpty(byResolved))
                {
                    standalonePw = byResolved;
                }
                else if (state.TryGetProjectPassword(sessionId, "standalone", out var byDefault)
                    && !string.IsNullOrEmpty(byDefault))
                {
                    standalonePw = byDefault;
                }
            }

            standaloneSource = new SsisSearchStandaloneSource(
                standalone.RootPath,
                standalone.PackagePath,
                standalone.PackageName,
                Password: standalonePw,
                standalone.Locked);
        }

        var cacheKey = SsisSolutionSearchEngine.ComputeCacheKey(projectSources, standaloneSource);
        if (!forceRefresh && state.TryGetSearchSnapshot(sessionId, cacheKey, out var cached) && cached is not null)
        {
            return (cached, true);
        }

        var built = SsisSolutionSearchEngine.BuildSnapshot(
            cacheKey,
            projectSources,
            standaloneSource,
            state.PasswordCrypto,
            token);
        state.SetSearchSnapshot(sessionId, built);
        return (built, false);
    }

    public static SsisStudioSearchResultDto ToDto(SsisSolutionSearchResult result) => new(
        Matches: result.Matches.Select(static m => new SsisStudioSearchMatchDto(
            m.Category,
            m.ProjectKey,
            m.ProjectName,
            m.PackageRelativePath,
            m.PackageName,
            m.Surface,
            m.NodeId,
            m.ParentTaskId,
            m.ScriptRelativePath,
            m.Line,
            m.Column,
            m.SymbolName,
            m.LocationLabel,
            m.Snippet,
            m.MatchStart,
            m.MatchLength,
            m.ReferenceKind)).ToList(),
        TotalMatches: result.TotalMatches,
        Truncated: result.Truncated,
        TimedOut: result.TimedOut,
        FilesIndexed: result.FilesIndexed,
        FilesTruncated: result.FilesTruncated,
        FromCache: result.FromCache,
        LockedProjectsSkipped: result.LockedProjectsSkipped.ToList(),
        ElapsedMs: result.ElapsedMs,
        NormalizedSymbol: result.NormalizedSymbol,
        SymbolKind: result.SymbolKind);
}

internal sealed class SsisSearchQueryHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.search.query";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioSearchQueryArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.Pattern, nameof(args.Pattern), SsisSearchLimits.MaxPatternChars, allowEmpty: true);

        if (args.Categories is { Count: > 16 })
        {
            throw new RequestException("INVALID_PARAMS", "Too many search categories.");
        }
        if (args.Categories is not null)
        {
            foreach (var cat in args.Categories)
            {
                if (!SsisSearchCategories.IsValid(cat))
                {
                    throw new RequestException("INVALID_PARAMS", $"Unsupported search category '{cat}'.");
                }
            }
        }
        if (!string.IsNullOrEmpty(args.ProjectKey))
        {
            SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);
        }
        if (args.MaxMatches is < 1 or > SsisSearchLimits.MaxMatches)
        {
            throw new RequestException("INVALID_PARAMS", $"maxMatches must be between 1 and {SsisSearchLimits.MaxMatches}.");
        }

        var (snapshot, fromCache) = SsisSearchSnapshotHelper.GetOrBuildSnapshot(
            state,
            args.SolutionSessionId,
            args.Projects,
            args.StandalonePackage,
            args.ForceRefresh == true,
            token);

        var query = new SsisSolutionSearchQuery(
            Pattern: args.Pattern,
            Categories: args.Categories,
            ProjectKey: args.ProjectKey,
            CaseSensitive: args.CaseSensitive == true,
            WholeWord: args.WholeWord == true,
            UseRegex: args.UseRegex == true,
            MaxMatches: args.MaxMatches);

        var result = SsisSolutionSearchEngine.Search(snapshot, query, fromCache, token);
        return Task.FromResult<object>(SsisSearchSnapshotHelper.ToDto(result));
    }
}

internal sealed class SsisFindReferencesHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.search.references";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioFindReferencesArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SymbolName, nameof(args.SymbolName), SsisSearchLimits.MaxPatternChars);

        var symbolKind = string.IsNullOrWhiteSpace(args.SymbolKind) ? SsisSymbolKinds.Auto : args.SymbolKind;
        if (!SsisSymbolKinds.IsValid(symbolKind))
        {
            throw new RequestException("INVALID_PARAMS", $"Unsupported symbolKind '{symbolKind}'.");
        }
        if (!string.IsNullOrEmpty(args.ProjectKey))
        {
            SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);
        }
        if (args.MaxMatches is < 1 or > SsisSearchLimits.MaxMatches)
        {
            throw new RequestException("INVALID_PARAMS", $"maxMatches must be between 1 and {SsisSearchLimits.MaxMatches}.");
        }

        var (snapshot, fromCache) = SsisSearchSnapshotHelper.GetOrBuildSnapshot(
            state,
            args.SolutionSessionId,
            args.Projects,
            args.StandalonePackage,
            args.ForceRefresh == true,
            token);

        var query = new SsisFindReferencesQuery(
            SymbolName: args.SymbolName,
            SymbolKind: symbolKind,
            ProjectKey: args.ProjectKey,
            MaxMatches: args.MaxMatches);

        var result = SsisSolutionSearchEngine.FindAllReferences(snapshot, query, fromCache, token);
        return Task.FromResult<object>(SsisSearchSnapshotHelper.ToDto(result));
    }
}
