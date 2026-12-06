using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Diff;

namespace Varia.Backend.SsisStudio;

internal static class SsisDiffLimits
{
    public const int MaxInlineTotalBytes = 1_572_864; // 1.5 MiB combined inline payload (fits cleanly under Protocol v2 4 MiB cap)
    public const int MaxChunkBase64Chars = ((SsisStudioWorkspaceState.DiffBlobStageStore.MaxChunkBytes + 2) / 3) * 4 + 16;
    public const long MaxWorkspaceFileBytes = SsisStudioWorkspaceState.DiffBlobStageStore.MaxBlobBytes; // 32 MiB
    public const int MaxRelativePathChars = 1024;
    public const int MaxStageIdChars = 128;
}

internal sealed class SsisDiffStageBeginHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.diff.stageBegin";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioDiffStageBeginArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);

        var stageId = state.DiffBlobs.Begin(args.SolutionSessionId, args.TotalBytes, args.ExpectedChunks);
        return Task.FromResult<object>(new SsisStudioDiffStageBeginResult(
            StageId: stageId,
            MaxChunkBytes: SsisStudioWorkspaceState.DiffBlobStageStore.MaxChunkBytes));
    }
}

internal sealed class SsisDiffStageChunkHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.diff.stageChunk";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioDiffStageChunkArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.StageId, nameof(args.StageId), SsisDiffLimits.MaxStageIdChars);

        if (string.IsNullOrEmpty(args.DataBase64))
        {
            throw new RequestException("INVALID_PARAMS", "Staged diff chunk payload must not be empty.");
        }
        if (args.DataBase64.Length > SsisDiffLimits.MaxChunkBase64Chars)
        {
            throw new RequestException("TOO_LARGE", "Staged diff chunk exceeds the 2 MiB limit.");
        }

        byte[] decoded;
        try
        {
            decoded = Convert.FromBase64String(args.DataBase64);
        }
        catch (FormatException)
        {
            throw new RequestException("INVALID_PARAMS", "Staged diff chunk payload must be valid Base64.");
        }

        var (receivedChunks, receivedBytes) = state.DiffBlobs.AddChunk(args.SolutionSessionId, args.StageId, args.Index, decoded);
        return Task.FromResult<object>(new SsisStudioDiffStageChunkResult(
            StageId: args.StageId,
            ReceivedChunks: receivedChunks,
            ReceivedBytes: receivedBytes));
    }
}

internal sealed class SsisDiffStageAbortHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.diff.stageAbort";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioDiffStageAbortArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        SsisStudioLimits.RequireBounded(args.StageId, nameof(args.StageId), SsisDiffLimits.MaxStageIdChars);

        var aborted = state.DiffBlobs.Abort(args.SolutionSessionId, args.StageId);
        return Task.FromResult<object>(new SsisStudioDiffStageAbortResult(Aborted: aborted));
    }
}

internal sealed class SsisSemanticDiffHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.diff.semantic";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioSemanticDiffArgs>(parameters, json);

        if (!string.IsNullOrEmpty(args.SolutionSessionId))
        {
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, nameof(args.SolutionSessionId), SsisStudioLimits.MaxNameChars);
        }
        if (!string.IsNullOrEmpty(args.RootPath))
        {
            SsisStudioLimits.RequireBounded(args.RootPath, nameof(args.RootPath), SsisStudioLimits.MaxPathChars);
        }
        if (!string.IsNullOrEmpty(args.ProjectDirectory))
        {
            SsisStudioLimits.RequireBounded(args.ProjectDirectory, nameof(args.ProjectDirectory), SsisStudioLimits.MaxPathChars);
        }
        if (!string.IsNullOrEmpty(args.ProjectKey))
        {
            SsisStudioLimits.RequireBounded(args.ProjectKey, nameof(args.ProjectKey), SsisStudioLimits.MaxNameChars);
        }
        if (!string.IsNullOrEmpty(args.RelativePath))
        {
            SsisStudioLimits.RequireBounded(args.RelativePath, nameof(args.RelativePath), SsisDiffLimits.MaxRelativePathChars);
        }
        if (!SemanticDiffFileKinds.IsValid(args.FileKind))
        {
            throw new RequestException("INVALID_PARAMS", $"Unsupported diff fileKind '{args.FileKind}'.");
        }

        ValidateInlineBudget(args.Before, args.After);

        byte[]? beforeBytes = null;
        byte[]? afterBytes = null;
        var beforeStageConsumed = false;
        var afterStageConsumed = false;

        try
        {
            var beforeText = ResolveSide(args.Before, args.SolutionSessionId, args.RootPath, out beforeBytes, out beforeStageConsumed);
            var afterText = ResolveSide(args.After, args.SolutionSessionId, args.RootPath, out afterBytes, out afterStageConsumed);

            var hints = !string.IsNullOrWhiteSpace(args.RootPath)
                ? ComponentHintsConfig.LoadForWorkspace(args.RootPath, args.ProjectDirectory)
                : ComponentHintsConfig.Empty;

            string? password = null;
            if (!string.IsNullOrWhiteSpace(args.SolutionSessionId)
                && !string.IsNullOrWhiteSpace(args.ProjectKey)
                && state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var cachedPw)
                && !string.IsNullOrEmpty(cachedPw))
            {
                password = cachedPw;
            }

            try
            {
                var diff = SsisSemanticDiffEngine.Compare(
                    fileKind: args.FileKind,
                    beforeContent: beforeText,
                    afterContent: afterText,
                    relativePath: args.RelativePath,
                    password: password,
                    hints: hints,
                    crypto: state.PasswordCrypto);

                return Task.FromResult<object>(ToDto(diff));
            }
            catch (SsisCoreException ex) when (ex.Code == "ENCRYPTED_PACKAGE_LOCKED")
            {
                return Task.FromResult<object>(new SsisStudioSemanticDiffResult(
                    FileKind: args.FileKind,
                    FileStatus: SemanticDiffChangeKinds.Modified,
                    HintsLoaded: hints.ConfigLoaded,
                    WasEncrypted: true,
                    Locked: true,
                    LockedCode: "ENCRYPTED_PACKAGE_LOCKED",
                    LockedMessage: ex.Message,
                    AddedCount: 0,
                    ModifiedCount: 0,
                    RemovedCount: 0,
                    Items: [],
                    ControlFlowCanvas: null,
                    DataFlowCanvases: [],
                    CodeDocument: null));
            }
        }
        finally
        {
            if (beforeBytes is not null)
            {
                CryptographicOperations.ZeroMemory(beforeBytes);
            }
            if (afterBytes is not null)
            {
                CryptographicOperations.ZeroMemory(afterBytes);
            }
            // If an error occurred before consuming either staged blob, scrub any unconsumed stageId immediately.
            if (!beforeStageConsumed && args.Before.Kind == "staged" && !string.IsNullOrWhiteSpace(args.Before.StageId) && !string.IsNullOrWhiteSpace(args.SolutionSessionId))
            {
                state.DiffBlobs.Abort(args.SolutionSessionId, args.Before.StageId);
            }
            if (!afterStageConsumed && args.After.Kind == "staged" && !string.IsNullOrWhiteSpace(args.After.StageId) && !string.IsNullOrWhiteSpace(args.SolutionSessionId))
            {
                state.DiffBlobs.Abort(args.SolutionSessionId, args.After.StageId);
            }
        }
    }

    private static void ValidateInlineBudget(SsisStudioDiffSideDto before, SsisStudioDiffSideDto after)
    {
        var totalInlineBytes = MeasureInlineSideBytes(before) + MeasureInlineSideBytes(after);
        if (totalInlineBytes > SsisDiffLimits.MaxInlineTotalBytes)
        {
            throw new RequestException(
                "TOO_LARGE",
                $"Combined inline diff payload exceeds {SsisDiffLimits.MaxInlineTotalBytes} bytes (1.5 MiB); use diff blob staging.");
        }
    }

    private static long MeasureInlineSideBytes(SsisStudioDiffSideDto side)
    {
        if (side.Kind != "inline") return 0;
        if (!string.IsNullOrEmpty(side.InlineBase64))
        {
            return ((long)side.InlineBase64.Length * 3L) / 4L;
        }
        if (!string.IsNullOrEmpty(side.InlineText))
        {
            return Encoding.UTF8.GetByteCount(side.InlineText);
        }
        return 0;
    }

    private string? ResolveSide(
        SsisStudioDiffSideDto side,
        string? solutionSessionId,
        string? rootPath,
        out byte[]? ownedBytes,
        out bool stageConsumed)
    {
        ownedBytes = null;
        stageConsumed = false;

        switch (side.Kind)
        {
            case "absent":
                return null;

            case "inline":
                if (!string.IsNullOrEmpty(side.InlineBase64))
                {
                    try
                    {
                        ownedBytes = Convert.FromBase64String(side.InlineBase64);
                    }
                    catch (FormatException)
                    {
                        throw new RequestException("INVALID_PARAMS", "Inline diff payload must be valid Base64.");
                    }
                    return DecodeUtf8WithBomStrip(ownedBytes);
                }
                return side.InlineText ?? string.Empty;

            case "staged":
                if (string.IsNullOrWhiteSpace(solutionSessionId))
                {
                    throw new RequestException("INVALID_PARAMS", "solutionSessionId is required when resolving a staged diff blob.");
                }
                if (string.IsNullOrWhiteSpace(side.StageId))
                {
                    throw new RequestException("INVALID_PARAMS", "stageId is required for staged diff side.");
                }
                SsisStudioLimits.RequireBounded(side.StageId, nameof(side.StageId), SsisDiffLimits.MaxStageIdChars);
                ownedBytes = state.DiffBlobs.Consume(solutionSessionId, side.StageId);
                stageConsumed = true;
                return DecodeUtf8WithBomStrip(ownedBytes);

            case "workspacePath":
                if (string.IsNullOrWhiteSpace(rootPath))
                {
                    throw new RequestException("INVALID_PARAMS", "rootPath is required when resolving a workspacePath diff side.");
                }
                if (string.IsNullOrWhiteSpace(side.Path))
                {
                    throw new RequestException("INVALID_PARAMS", "path is required for workspacePath diff side.");
                }
                SsisStudioLimits.RequireBounded(side.Path, nameof(side.Path), SsisStudioLimits.MaxPathChars);
                var canonicalRoot = SsisPathGuard.CanonicalizeRoot(rootPath);
                var resolved = SsisPathGuard.ResolveContainedPath(canonicalRoot, side.Path);
                var info = new FileInfo(resolved);
                if (!info.Exists)
                {
                    return null;
                }
                if ((info.Attributes & (FileAttributes.Directory | FileAttributes.Device)) != 0)
                {
                    throw new RequestException("SSIS_PATH_VIOLATION", "Workspace diff target must be a regular file.");
                }
                if (info.Length > SsisDiffLimits.MaxWorkspaceFileBytes)
                {
                    throw new RequestException("TOO_LARGE", $"Workspace diff file exceeds the {SsisDiffLimits.MaxWorkspaceFileBytes / (1024 * 1024)} MiB limit.");
                }
                ownedBytes = ReadBoundedFileBytes(resolved, SsisDiffLimits.MaxWorkspaceFileBytes);
                return DecodeUtf8WithBomStrip(ownedBytes);

            default:
                throw new RequestException("INVALID_PARAMS", $"Unsupported diff side kind '{side.Kind}'.");
        }
    }

    private static byte[] ReadBoundedFileBytes(string resolvedPath, long maxBytes)
    {
        using var fs = new FileStream(resolvedPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        using var ms = new MemoryStream();
        var buffer = new byte[64 * 1024];
        try
        {
            long total = 0;
            while (true)
            {
                var read = fs.Read(buffer, 0, buffer.Length);
                if (read == 0) break;
                total += read;
                if (total > maxBytes)
                {
                    throw new RequestException("TOO_LARGE", $"Workspace diff file exceeded the {maxBytes / (1024 * 1024)} MiB limit during read.");
                }
                ms.Write(buffer, 0, read);
            }
            return ms.ToArray();
        }
        finally
        {
            CryptographicOperations.ZeroMemory(buffer);
            if (ms.TryGetBuffer(out var seg) && seg.Array is not null)
            {
                CryptographicOperations.ZeroMemory(seg.Array);
            }
        }
    }

    private static string DecodeUtf8WithBomStrip(byte[] bytes)
    {
        if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
        {
            return Encoding.UTF8.GetString(bytes, 3, bytes.Length - 3);
        }
        return Encoding.UTF8.GetString(bytes);
    }

    private static SsisStudioSemanticDiffResult ToDto(SemanticDiffResult diff) => new(
        FileKind: diff.FileKind,
        FileStatus: diff.FileStatus,
        HintsLoaded: diff.HintsLoaded,
        WasEncrypted: diff.WasEncrypted,
        Locked: false,
        LockedCode: null,
        LockedMessage: null,
        AddedCount: diff.AddedCount,
        ModifiedCount: diff.ModifiedCount,
        RemovedCount: diff.RemovedCount,
        Items: diff.Items.Select(static item => new SsisStudioSemanticDiffItemDto(
            item.Id,
            item.Category,
            item.Name,
            item.ChangeKind,
            item.ObjectType,
            item.ParentId,
            item.CanvasNodeId,
            item.DataFlowTaskId,
            item.Summary,
            item.Properties.Select(static prop => new SsisStudioSemanticDiffPropertyDto(
                prop.Path,
                prop.Label,
                prop.ChangeKind,
                prop.BeforeValue,
                prop.AfterValue,
                prop.Language,
                prop.IsSensitive,
                prop.IsCodeLike)).ToList())).ToList(),
        ControlFlowCanvas: diff.ControlFlowCanvas is null
            ? null
            : new SsisStudioDiffControlFlowCanvasDto(
                diff.ControlFlowCanvas.Nodes.Select(static n => new SsisStudioDiffCanvasNodeDto(
                    n.Id, n.Name, n.Kind, n.CreationName, n.IsContainer, n.ParentId, n.Disabled, n.DiffStatus)).ToList(),
                diff.ControlFlowCanvas.Edges.Select(static e => new SsisStudioDiffCanvasEdgeDto(
                    e.Id, e.FromId, e.ToId, e.Value, e.EvalOp, e.Expression, e.LogicalAnd, e.DiffStatus)).ToList(),
                new Dictionary<string, string>(diff.ControlFlowCanvas.Overlays, StringComparer.Ordinal)),
        DataFlowCanvases: diff.DataFlowCanvases.Select(static df => new SsisStudioDiffDataFlowCanvasDto(
            df.TaskId,
            df.TaskName,
            df.Components.Select(static c => new SsisStudioDiffDataFlowNodeDto(
                c.Id, c.Name, c.ComponentClassId, c.Role, c.Kind, c.DisplayLabel, c.ColumnCount, c.DiffStatus)).ToList(),
            df.Paths.Select(static p => new SsisStudioDiffDataFlowEdgeDto(
                p.Id, p.SourceComponentId, p.TargetComponentId, p.Name, p.IsErrorOutput, p.DiffStatus)).ToList(),
            new Dictionary<string, string>(df.Overlays, StringComparer.Ordinal))).ToList(),
        CodeDocument: diff.CodeDocument is null
            ? null
            : new SsisStudioDiffCodeDocumentDto(
                diff.CodeDocument.BeforeText,
                diff.CodeDocument.AfterText,
                diff.CodeDocument.Language,
                diff.CodeDocument.AddedLines,
                diff.CodeDocument.RemovedLines));
}
