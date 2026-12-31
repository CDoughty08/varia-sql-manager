using System.Text.Json.Serialization;

namespace Varia.Ssis.ScriptLangHost;

public static class ScriptLangLimits
{
    public const int MaxSessions = 16;
    public const int MaxFilesPerSession = 128;
    public const int MaxSharedLibraries = 16;
    public const int MaxFileChars = 1_000_000;
    public const long MaxTotalChars = 8_000_000;
    public const int MaxDiagnostics = 256;
    public const int MaxCompletions = 200;
    public const int MaxRelativePathChars = 512;
    public const int MaxProjectIdChars = 128;
    public const int MaxProjectNameChars = 128;
    public const int MaxAllowlistedReferencePaths = 64;
    public const int DefaultRequestTimeoutMs = 10_000;
    public const string PrimaryProjectId = "primary";
}

public static class ScriptLangErrorCodes
{
    public const string InvalidParams = "INVALID_PARAMS";
    public const string NotFound = "NOT_FOUND";
    public const string LimitExceeded = "LIMIT_EXCEEDED";
    public const string ScriptDirectiveForbidden = "SCRIPT_DIRECTIVE_FORBIDDEN";
    public const string PathViolation = "PATH_VIOLATION";
    public const string ReferenceForbidden = "REFERENCE_FORBIDDEN";
    public const string Cancelled = "CANCELLED";
    public const string Timeout = "TIMEOUT";
    public const string Busy = "BUSY";
    public const string MethodNotFound = "METHOD_NOT_FOUND";
    public const string BackendError = "BACKEND_ERROR";
}

public sealed class ScriptLangException(string code, string message, Exception? inner = null)
    : Exception(message, inner)
{
    public string Code { get; } = code;
}

public static class ScriptLangMethodNames
{
    public const string Health = "scriptLang.health";
    public const string OpenSession = "scriptLang.openSession";
    public const string UpdateDocument = "scriptLang.updateDocument";
    public const string Diagnostics = "scriptLang.diagnostics";
    public const string Complete = "scriptLang.complete";
    public const string Hover = "scriptLang.hover";
    public const string Definition = "scriptLang.definition";
    public const string CloseSession = "scriptLang.closeSession";
    public const string MigrateTierB = "scriptLang.migrateTierB";

    public static readonly IReadOnlyList<string> All =
    [
        Health,
        OpenSession,
        UpdateDocument,
        Diagnostics,
        Complete,
        Hover,
        Definition,
        CloseSession,
        MigrateTierB,
    ];
}

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record ScriptLangFileInput(
    string RelativePath,
    string Content,
    bool ReadOnly = false);

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record ScriptLangSharedLibraryInput(
    string ProjectId,
    string Name,
    string RootRelativePath,
    IReadOnlyList<ScriptLangFileInput> Files);

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record ScriptLangOpenSessionRequest(
    string ProjectName,
    IReadOnlyList<ScriptLangFileInput> Files,
    string? SessionId = null,
    string? TargetFramework = null,
    string? Tier = null,
    string? TargetServerVersion = null,
    IReadOnlyList<ScriptLangSharedLibraryInput>? SharedLibraries = null,
    IReadOnlyList<string>? AllowlistedReferencePaths = null,
    bool OptionalReferences = false);

public sealed record ScriptLangOpenSessionResponse(
    string SessionId,
    int Version,
    int FileCount,
    int SharedLibraryCount,
    int ReferenceCount,
    IReadOnlyList<string> ReferenceNames);

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record ScriptLangUpdateDocumentRequest(
    string SessionId,
    string ProjectId,
    string RelativePath,
    string Content,
    long? DocumentVersion = null);

public sealed record ScriptLangUpdateDocumentResponse(
    string SessionId,
    int Version,
    int FileCount);

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record ScriptLangDiagnosticsRequest(
    string SessionId,
    string? ProjectId = null,
    string? RelativePath = null);

public sealed record ScriptLangDiagnosticItem(
    string ProjectId,
    string RelativePath,
    string Id,
    string Severity,
    string Message,
    int StartLine,
    int StartColumn,
    int EndLine,
    int EndColumn);

public sealed record ScriptLangDiagnosticsResponse(
    string SessionId,
    int Version,
    IReadOnlyList<ScriptLangDiagnosticItem> Items,
    bool Truncated);

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record ScriptLangPositionRequest(
    string SessionId,
    string ProjectId,
    string RelativePath,
    int Line,
    int Column,
    string? TriggerCharacter = null);

public sealed record ScriptLangCompletionItem(
    string Label,
    string Kind,
    string? Detail,
    string? Documentation,
    string? InsertText,
    int SortOrder);

public sealed record ScriptLangCompleteResponse(
    string SessionId,
    int Version,
    IReadOnlyList<ScriptLangCompletionItem> Items,
    bool IsIncomplete);

public sealed record ScriptLangHoverResponse(
    string SessionId,
    int Version,
    bool Found,
    string? Signature,
    string? SymbolKind,
    string? ContainingSymbol,
    string? Documentation,
    int StartLine,
    int StartColumn,
    int EndLine,
    int EndColumn);

public sealed record ScriptLangDefinitionResponse(
    string SessionId,
    int Version,
    bool Found,
    string? ProjectId,
    string? RelativePath,
    string? SymbolName,
    int StartLine,
    int StartColumn,
    int EndLine,
    int EndColumn);

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record ScriptLangCloseSessionRequest(string SessionId);

public sealed record ScriptLangCloseSessionResponse(string SessionId, bool Closed);

public sealed record ScriptLangHealthResponse(
    string Runtime,
    string RoslynVersion,
    int ActiveSessions,
    int MaxSessions,
    bool AnalyzersEnabled);

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record ScriptLangMigrateTierBRequest(
    string Kind,
    IReadOnlyList<ScriptLangFileInput> Files,
    string? ComponentRole = null,
    IReadOnlyList<string>? ReadOnlyVariables = null,
    IReadOnlyList<string>? ReadWriteVariables = null);

public sealed record ScriptLangMigrationIssue(
    string RelativePath,
    int Line,
    string Symbol,
    string Message);

public sealed record ScriptLangMigratedFile(
    string RelativePath,
    string OriginalContent,
    string MigratedContent,
    bool Changed);

public sealed record ScriptLangMigrateTierBResponse(
    bool CanMigrate,
    IReadOnlyList<ScriptLangMigrationIssue> Blockers,
    IReadOnlyList<ScriptLangMigrationIssue> Warnings,
    IReadOnlyList<string> Changes,
    IReadOnlyList<ScriptLangMigratedFile> Files);
