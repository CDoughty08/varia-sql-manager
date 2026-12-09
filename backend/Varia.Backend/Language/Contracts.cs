namespace Varia.Backend.Language;

// LSP positions are zero-based UTF-16 offsets. Engine-specific connection options and credentials never cross this API.
internal sealed record LanguagePosition(int Line, int Character);
internal sealed record LanguageRange(LanguagePosition Start, LanguagePosition End);
internal sealed record LanguageContext(string ProviderId, string? ConnectionId = null, string? Database = null,
    string? DefaultSchema = null, string? Project = null, string? Dataset = null);
internal sealed record LanguageRequest(string DocumentId, int Version, string Text, LanguageContext Context, LanguagePosition Position, string? RequestId = null);
internal sealed record LanguageRefreshRequest(string DocumentId, int Version, string Text, LanguageContext Context);
internal sealed record LanguageDiagnosticsRequest(string DocumentId, int Version, string Text, LanguageContext Context, bool Active = false);
internal sealed record LanguageRefreshResult(bool Refreshed);
internal sealed record LanguageCloseArgs(string DocumentId);
internal sealed record LanguageCloseResult(bool Closed);
internal sealed record LanguageTextEdit(LanguageRange Range, string NewText);
internal sealed record LanguageCompletionItem(string Label, int? Kind = null, string? Detail = null, string? Documentation = null,
    string? InsertText = null, int? InsertTextFormat = null, LanguageTextEdit? TextEdit = null, string? SortText = null, string? FilterText = null);
// NameFollowers: a new name (an alias) may be written at the caret, and these keywords can follow there; the renderer decides
// from them whether Enter keeps the typed word rather than accepting a suggestion. NamesOnly: only a name can be written at the
// caret (an object, a member, a database, an insert column), so a typed word that spells a keyword is still a name's prefix.
// TypesOnly: only a data type can be written at the caret, so only a type's name typed in full is kept. StatementMayStart: the
// word starts its line after a finished statement, so a new statement may begin there (statement keywords are listed and ranked).
// ContinuesQuery: with StatementMayStart, the open statement is a query or DML one, whose clauses (WHERE, GROUP BY) may go on.
// CaseOpen: a CASE is open at the word's parenthesis level. MergeOpen: the word is at a MERGE's top level. SortsFollow: ASC or
// DESC can follow there (an ORDER BY at the word's level, or a key's column list). The renderer ranks keywords from these.
// KeywordsOnly: only the listed keywords can go at the caret, so a word that starts one of them is that keyword's start.
internal sealed record LanguageCompletionResult(IReadOnlyList<LanguageCompletionItem> Items, bool IsIncomplete, IReadOnlyList<string>? NameFollowers = null,
    bool? NamesOnly = null, bool? TypesOnly = null, bool? StatementMayStart = null, bool? ContinuesQuery = null, bool? CaseOpen = null,
    bool? MergeOpen = null, bool? SortsFollow = null, bool? KeywordsOnly = null, IReadOnlyList<string>? LineKeywords = null);
internal sealed record LanguageHover(string Contents, LanguageRange? Range = null);
internal sealed record LanguageDiagnostic(LanguageRange Range, string Message, int Severity = 1, string? Code = null, string? Source = null);
internal sealed record LanguageDiagnosticResult(int Version, IReadOnlyList<LanguageDiagnostic> Items, bool IsIncomplete = false,
    IReadOnlyList<string>? ColdDatabases = null, bool? ColdTruncated = null, int? ColdCount = null, long? AttachSequence = null);
internal sealed record LanguageProviderStatus(string Id, bool Configured, bool Completion, bool Hover, string? Reason = null, bool Refresh = false, bool Diagnostics = false);
internal sealed record LanguageStatus(IReadOnlyList<LanguageProviderStatus> Providers);
internal sealed record LanguageStatusArgs;
/// <summary>language.definition's answer: the object (its database, schema, name, and Object Explorer kind and subtype) and the
/// span of the name it was found from.</summary>
internal sealed record LanguageDefinition(string Database, string Schema, string Name, string Kind, string? Subtype, LanguageRange Range);
