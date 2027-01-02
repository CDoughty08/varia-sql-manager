using System.Collections.Concurrent;
using System.Text;
using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language;

/// <summary>What kind of T-SQL completion site the caret is at.</summary>
internal enum TsqlSiteKind
{
    None,
    StatementStart,
    UseDatabase,
    Object,
    AfterFromTable,
    JoinCondition,
    Member,
    Expression,
    InsertColumnList,
    CastType,
    DatePart,
    SystemGlobal,
    LocalVariable,
    /// <summary>After a column's type in a table's definition (`CREATE TABLE t (a INT |`): the column's options.</summary>
    ColumnOptions,
    /// <summary>After a column's type in `ALTER TABLE t ALTER COLUMN a INT |`: NULL, NOT NULL, COLLATE.</summary>
    AlterColumnOptions,
    /// <summary>After a MERGE's `WHEN [NOT] MATCHED ... THEN`: UPDATE, DELETE or INSERT.</summary>
    MergeAction,
    /// <summary>Where only a few keywords can go (<see cref="TsqlCompletionContext.SiteKeywords"/>): a DML trigger's events, ROWS after
    /// OFFSET's count, a foreign key's events and actions, SELECT after UNION, INTO after a cursor's FETCH, an INSERT's source.</summary>
    Keywords
}

/// <summary>Hints what object kinds belong at an Object site.</summary>
internal enum TsqlObjectHint
{
    TableOrView,
    TableSource,
    TableDdl,
    TableOrViewDdl,
    Sequence,
    Synonym,
    SynonymBase,
    Procedure,
    ProcedureDdl,
    View,
    Function,
    Trigger,
    Grantable,
    DataType,
    TableValuedFunction,
    Any
}

/// <summary>A column defined in script-local SQL (#temp, @table, CTE, derived table, PIVOT/UNPIVOT, OPENJSON).</summary>
internal sealed record LocalColumn(string Name, string? TypeText = null, bool? Nullable = null);

/// <summary>A script-local table (#temp, ##global_temp) or batch-local @table variable.</summary>
internal sealed record LocalTable(
    string Name,
    bool IsTableVariable,
    IReadOnlyList<LocalColumn> Columns,
    IReadOnlyList<TsqlSourceRef>? SelectIntoSources = null,
    bool SelectIntoStar = false,
    TsqlObjectRef? TableTypeRef = null);

/// <summary>A batch-local @scalar variable or procedure/function parameter.</summary>
internal sealed record LocalVariable(string Name, string? TypeText);

/// <summary>A catalog object reference (database, schema, name).</summary>
internal sealed record TsqlObjectRef(string? Database, string? Schema, string Name);

internal sealed record TsqlExecArguments(TsqlObjectRef Procedure, IReadOnlyList<string> Named, int Positional);

/// <summary>A source visible in the caret's query scope: catalog table/view/TVF, CTE, #temp, @table, derived table, PIVOT/UNPIVOT, or OUTPUT virtual table.</summary>
internal sealed record TsqlSourceRef(
    string ExposureName,
    string RawQualifier,
    bool HasExplicitAlias,
    string Kind, // "table", "cte", "temp", "tableVar", "derived", "output", "pivot", "unpivot", "openjson"
    TsqlObjectRef? ObjectRef = null,
    IReadOnlyList<LocalColumn>? InlineColumns = null,
    bool HasStar = false,
    IReadOnlyList<TsqlSourceRef>? StarSources = null,
    IReadOnlyList<string>? ExcludedColumns = null,
    bool IsOuter = false);

/// <summary>A CTE visible in the current statement.</summary>
internal sealed record TsqlCteInfo(string Name, IReadOnlyList<LocalColumn> Columns, bool HasStar, IReadOnlyList<TsqlSourceRef> StarSources);

/// <summary>Full in-process reading of a T-SQL document at a completion caret.</summary>
internal sealed record TsqlCompletionContext(
    TsqlSiteKind Site,
    TsqlObjectHint ObjectHint,
    LanguageRange ReplacementRange,
    string Typed,
    bool Quoted,
    bool ParenAhead,
    string? ActiveDatabase,
    IReadOnlyList<string> QualifierParts,
    bool MemberIsObjectPosition,
    IReadOnlyList<TsqlSourceRef> Sources,
    IReadOnlyList<TsqlSourceRef> OuterSources,
    TsqlSourceRef? JoinRightSource,
    IReadOnlyList<TsqlSourceRef> JoinLeftSources,
    TsqlSourceRef? InsertTarget,
    IReadOnlySet<string> OutputAliases,
    IReadOnlyList<TsqlCteInfo> Ctes,
    IReadOnlyDictionary<string, LocalTable> TempTables,
    IReadOnlyDictionary<string, LocalTable> TableVariables,
    IReadOnlyDictionary<string, LocalVariable> ScalarVariables,
    bool InOutputClause,
    bool InOrderBy,
    IReadOnlyList<string>? NameFollowers = null,
    bool NamesOnly = false,
    bool TypesOnly = false,
    bool StatementMayStart = false,
    bool ContinuesQuery = false,
    bool CaseOpen = false,
    bool MergeOpen = false,
    bool SortsFollow = false,
    bool TableType = false,
    IReadOnlyList<string>? SiteKeywords = null,
    bool SetOperatorsFollow = false,
    bool SubqueryMayOpen = false,
    IReadOnlyList<string>? LineKeywords = null,
    TsqlExecArguments? ExecArguments = null,
    bool InTrigger = false);

/// <summary>Full in-process reading of a T-SQL document at a hover position.</summary>
internal sealed record TsqlHoverContext(
    LanguageRange Range,
    IReadOnlyList<string> Parts,
    int HoveredSegmentIndex,
    bool IsObjectPosition,
    bool IsCall,
    bool IsTypePosition,
    bool IsUseDatabase,
    string? ActiveDatabase,
    IReadOnlyList<TsqlSourceRef> Sources,
    IReadOnlyList<TsqlSourceRef> OuterSources,
    IReadOnlyList<TsqlCteInfo> Ctes,
    IReadOnlyDictionary<string, LocalTable> TempTables,
    IReadOnlyDictionary<string, LocalTable> TableVariables,
    IReadOnlyDictionary<string, LocalVariable> ScalarVariables);

/// <summary>In-process ScriptDom (<see cref="TSql180Parser"/>) T-SQL scope and caret-site reader.
/// Combines bounded ScriptDom AST analysis (with minimal cursor repair for incomplete mid-typing SQL)
/// and ScriptDom token-stream scanning so completion and hover work cleanly in &lt; 5 ms on both
/// complete and partially typed scripts without logging SQL text or risking stack overflow.</summary>
internal static partial class TsqlScopeReader
{
    private const string CursorMarker = "__varia_tsql_caret_7a3c__";
    private const int MaxScriptTokens = 1_000_000;
    private const int MaxLocalTables = 256;
    private const int MaxLocalVariables = 512;
    private const int MaxSelectIntoParses = 16;
    /// <summary>Reserved virtual stack for each reusable ScriptDom AST parser thread (committed lazily by the OS),
    /// eliminating StackOverflowException across all T-SQL grammar rules within BoundedCompletionSyntax's 16,384-token limit
    /// on both 512 KB macOS and 1 MB Windows ThreadPool stacks without per-keystroke thread creation cost.</summary>
    private const int ParseThreadStackBytes = 32 * 1024 * 1024;

    private static readonly Lazy<ParseWorker> ForegroundParseWorker = new(() => new ParseWorker("Varia.ScriptDomParser.Foreground"), LazyThreadSafetyMode.ExecutionAndPublication);
    private static readonly Lazy<ParseWorker> BackgroundParseWorker = new(() => new ParseWorker("Varia.ScriptDomParser.Background"), LazyThreadSafetyMode.ExecutionAndPublication);
    private static readonly Lazy<ParseWorker> FormatParseWorker = new(() => new ParseWorker("Varia.ScriptDomParser.Format"), LazyThreadSafetyMode.ExecutionAndPublication);

    private sealed class ParseWorker
    {
        private readonly BlockingCollection<Action> queue = [];
        private readonly int threadId;

        public ParseWorker(string name)
        {
            var thread = new Thread(Run, ParseThreadStackBytes) { IsBackground = true, Name = name };
            threadId = thread.ManagedThreadId;
            thread.Start();
        }

        private void Run()
        {
            foreach (var work in queue.GetConsumingEnumerable()) work();
        }

        public T Invoke<T>(Func<T> action, CancellationToken cancellationToken) =>
            InvokeAsync(action, cancellationToken).GetAwaiter().GetResult();

        public Task<T> InvokeAsync<T>(Func<T> action, CancellationToken cancellationToken)
        {
            if (Environment.CurrentManagedThreadId == threadId)
            {
                cancellationToken.ThrowIfCancellationRequested();
                return Task.FromResult(action());
            }
            if (cancellationToken.IsCancellationRequested) return Task.FromCanceled<T>(cancellationToken);
            var tcs = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
            queue.Add(() =>
            {
                if (cancellationToken.IsCancellationRequested) { tcs.TrySetCanceled(cancellationToken); return; }
                try { tcs.TrySetResult(action()); }
                catch (Exception ex) { tcs.TrySetException(ex); }
            });
            return cancellationToken.CanBeCanceled ? AwaitWithCancellationAsync(tcs, cancellationToken) : tcs.Task;
        }

        private static async Task<T> AwaitWithCancellationAsync<T>(TaskCompletionSource<T> tcs, CancellationToken cancellationToken)
        {
            using var registration = cancellationToken.Register(
                static (state, token) => ((TaskCompletionSource<T>)state!).TrySetCanceled(token),
                tcs);
            return await tcs.Task.ConfigureAwait(false);
        }
    }

    internal static T RunOnParseThread<T>(Func<T> action, CancellationToken cancellationToken) =>
        ForegroundParseWorker.Value.Invoke(action, cancellationToken);

    internal static Task<T> RunOnParseThreadAsync<T>(Func<T> action, CancellationToken cancellationToken) =>
        ForegroundParseWorker.Value.InvokeAsync(action, cancellationToken);

    internal static T RunOnBackgroundParseThread<T>(Func<T> action, CancellationToken cancellationToken) =>
        BackgroundParseWorker.Value.Invoke(action, cancellationToken);

    internal static Task<T> RunOnBackgroundParseThreadAsync<T>(Func<T> action, CancellationToken cancellationToken) =>
        BackgroundParseWorker.Value.InvokeAsync(action, cancellationToken);

    internal static T RunOnFormatThread<T>(Func<T> action, CancellationToken cancellationToken) =>
        FormatParseWorker.Value.Invoke(action, cancellationToken);

    internal static Task<T> RunOnFormatThreadAsync<T>(Func<T> action, CancellationToken cancellationToken) =>
        FormatParseWorker.Value.InvokeAsync(action, cancellationToken);

    private static readonly HashSet<TSqlTokenType> StatementStarters =
    [
        TSqlTokenType.Select, TSqlTokenType.Insert, TSqlTokenType.Update, TSqlTokenType.Delete,
        TSqlTokenType.Merge, TSqlTokenType.With, TSqlTokenType.Declare, TSqlTokenType.Set,
        TSqlTokenType.Exec, TSqlTokenType.Execute, TSqlTokenType.If, TSqlTokenType.While,
        TSqlTokenType.Begin, TSqlTokenType.Create, TSqlTokenType.Alter, TSqlTokenType.Drop,
        TSqlTokenType.Truncate, TSqlTokenType.Use, TSqlTokenType.Print, TSqlTokenType.Return,
        TSqlTokenType.Fetch, TSqlTokenType.Open, TSqlTokenType.Close, TSqlTokenType.Deallocate, TSqlTokenType.GoTo,
        TSqlTokenType.Grant, TSqlTokenType.Deny, TSqlTokenType.Revoke
    ];

    internal static TsqlCompletionContext ReadCompletion(string text, LanguagePosition position, string? defaultDatabase, CancellationToken cancellationToken = default) =>
        ReadCompletionAsync(text, position, defaultDatabase, cancellationToken).GetAwaiter().GetResult();

    internal static async Task<TsqlCompletionContext> ReadCompletionAsync(string text, LanguagePosition position, string? defaultDatabase, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var cursor = TsqlLanguageService.CompletionOffset(text, position);
        var emptyRange = new LanguageRange(position, position);
        if (cursor < 0 || text.Length > TsqlLanguageService.MaxTextCharacters)
            return EmptyCompletion(emptyRange, defaultDatabase);

        var parser = new TSql180Parser(initialQuotedIdentifiers: true);
        var tokens = parser.GetTokenStream(new StringReader(text), out _);
        if (tokens.Count == 0 || tokens.Count > MaxScriptTokens)
            return EmptyCompletion(emptyRange, defaultDatabase);

        // 1. Check if caret is inside a comment or string literal.
        if (IsInsideCommentOrString(tokens, cursor))
            return EmptyCompletion(emptyRange, defaultDatabase);

        // 2. Locate batch bounds (GO) and extract script-wide USE / #temp and batch-local @table / @scalar.
        var (batchFrom, batchTo) = FindBatchBounds(tokens, text.Length, cursor);
        var tempTables = new Dictionary<string, LocalTable>(StringComparer.OrdinalIgnoreCase);
        var tableVars = new Dictionary<string, LocalTable>(StringComparer.OrdinalIgnoreCase);
        var scalarVars = new Dictionary<string, LocalVariable>(StringComparer.OrdinalIgnoreCase);

        var activeDatabase = await CollectScriptAndBatchLocalsAsync(tokens, text, cursor, batchFrom, defaultDatabase, tempTables, tableVars, scalarVars, cancellationToken);

        // 3. Determine replacement span, typed text, quoting, and token index immediately before the word.
        var (replaceStart, replaceEnd, typed, quoted, beforeWordIdx, parenAhead) = ReadWordAtCaret(text, tokens, cursor);
        var replaceRange = new LanguageRange(DefinitionNames.PositionOf(text, replaceStart), DefinitionNames.PositionOf(text, replaceEnd));

        // 4. Locate statement bounds within the current batch.
        var (stmtFrom, stmtTo) = FindStatementBounds(tokens, batchFrom, batchTo, cursor, cancellationToken);

        // 5. Parse statement scope (AST with smart cursor repair, falling back to token scan).
        var stmtScope = await ParseStatementScopeAsync(text, tokens, stmtFrom, stmtTo, replaceStart, replaceEnd, cursor, tempTables, tableVars, cancellationToken);

        // 6. Classify the caret site from token context + statement scope.
        var (site, objHint, qualifierParts, memberIsObject, insertTarget, inOrderBy, inOutput) =
            ClassifySite(text, tokens, stmtFrom, stmtTo, replaceStart, typed, quoted, beforeWordIdx, stmtScope);
        var trigger = TriggerTarget(tokens, batchFrom, beforeWordIdx);
        IReadOnlyList<string>? hints = null;
        if (beforeWordIdx >= 0 && tokens[beforeWordIdx].Offset >= stmtFrom)
        {
            var target = ColumnListTarget(tokens, beforeWordIdx, stmtFrom, stmtScope.DmlTarget, trigger, out hints);
            if (hints is not null) site = TsqlSiteKind.Keywords;
            else if (target is not null)
            {
                site = TsqlSiteKind.InsertColumnList;
                insertTarget = target;
            }
        }
        // A keyword-only site names nothing (`... WHERE a > 1 WITH fu`, which the bounds split as a CTE's WITH).
        // ALTER AUTHORIZATION ... TO | takes a principal's name as well as SCHEMA OWNER, so a typed name stays a name on Enter. A follower
        // is a keyword's first word, as the renderer compares it (`sc` accepts SCHEMA OWNER, `scott` stays).
        var nameFollowers = site == TsqlSiteKind.Keywords ? (AuthorizationToAt(tokens, beforeWordIdx, stmtFrom) ? ["SCHEMA"] : null)
            : NameFollowersAt(tokens, site, beforeWordIdx, stmtFrom);

        // If cursor is in a DML OUTPUT clause, expose inserted / deleted virtual tables with DML target's schema.
        // A cursor's `FETCH ... FROM c` and a REVOKE's `FROM principal` name no table source.
        var sources = StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Fetch) || StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Revoke)
            ? [] : stmtScope.Sources;
        if (trigger is not null)
            sources = sources.Select(source => BindTriggerSource(source, trigger)).ToArray();
        if (site == TsqlSiteKind.Expression && IndexFilterTarget(tokens, beforeWordIdx, stmtFrom) is { } filtered)
            sources = [filtered];
        if (inOutput && stmtScope.DmlTarget is { } dmlTarget)
        {
            var augmented = new List<TsqlSourceRef>(sources.Count + 2);
            augmented.Add(dmlTarget with { ExposureName = "inserted", RawQualifier = "inserted", HasExplicitAlias = true, Kind = "output" });
            augmented.Add(dmlTarget with { ExposureName = "deleted", RawQualifier = "deleted", HasExplicitAlias = true, Kind = "output" });
            augmented.AddRange(sources);
            sources = augmented;
        }

        // For JoinCondition, find the joined right source and left sources if AST didn't already split them.
        var joinRight = stmtScope.JoinRightSource;
        var joinLeft = stmtScope.JoinLeftSources;
        if (site == TsqlSiteKind.JoinCondition && joinRight is null && sources.Count >= 2)
        {
            joinRight = sources[^1];
            joinLeft = [.. sources.Take(sources.Count - 1)];
        }

        var (head, singleQuery) = StatementHead(tokens, stmtFrom, beforeWordIdx);
        var blocks = OpenBlocksAt(tokens, stmtFrom, beforeWordIdx);
        return new TsqlCompletionContext(
            site,
            objHint,
            replaceRange,
            typed,
            quoted,
            parenAhead,
            activeDatabase,
            qualifierParts,
            memberIsObject,
            sources,
            stmtScope.OuterSources,
            joinRight,
            joinLeft,
            insertTarget ?? stmtScope.InsertTarget,
            inOrderBy ? stmtScope.OutputAliases : new HashSet<string>(StringComparer.Ordinal),
            stmtScope.Ctes,
            tempTables,
            tableVars,
            scalarVars,
            inOutput,
            inOrderBy,
            nameFollowers,
            site is TsqlSiteKind.Object or TsqlSiteKind.Member or TsqlSiteKind.UseDatabase or TsqlSiteKind.InsertColumnList,
            site is TsqlSiteKind.CastType,
            site is TsqlSiteKind.Expression or TsqlSiteKind.AfterFromTable or TsqlSiteKind.ColumnOptions or TsqlSiteKind.AlterColumnOptions
                && !singleQuery && StartsLineAfterValue(text, tokens, beforeWordIdx, replaceStart, stmtFrom),
            // A query goes on at its table source, and after `IF EXISTS (...)` too, whose head is no query.
            (head >= 0 && tokens[head].TokenType is TSqlTokenType.Select or TSqlTokenType.With or TSqlTokenType.Insert or TSqlTokenType.Update
                or TSqlTokenType.Delete or TSqlTokenType.Merge) || InSelectQuery(tokens, beforeWordIdx, stmtFrom)
                // CREATE USER u FROM LOGIN l, RESTORE ... FROM, GET CONVERSATION GROUP ... FROM name no table source.
                || (site == TsqlSiteKind.AfterFromTable && (ReceivesBefore(tokens, head, beforeWordIdx) || !(head >= 0 && (tokens[head].TokenType is TSqlTokenType.Create or TSqlTokenType.Alter or TSqlTokenType.Drop or TSqlTokenType.Restore
                    || IsContextKeyword(tokens[head], "GET"))))),
            blocks.CaseOpen,
            blocks.MergeOpen,
            blocks.SortsFollow,
            site == TsqlSiteKind.CastType && TakesTableType(tokens, beforeWordIdx, stmtFrom),
            site == TsqlSiteKind.Keywords || site == TsqlSiteKind.Object && objHint is TsqlObjectHint.Grantable or TsqlObjectHint.Trigger
                ? hints ?? SiteKeywordsAt(tokens, beforeWordIdx, stmtFrom, WordStartsLine(text, tokens, beforeWordIdx, replaceStart))
                // BEGIN |: a transaction as well as a block's first statement.
                : site == TsqlSiteKind.StatementStart && beforeWordIdx >= 0 && tokens[beforeWordIdx].TokenType == TSqlTokenType.Begin ? TsqlCatalog.BeginTransactionKeywords
                // ALTER AUTHORIZATION ON |: the securable classes with the objects.
                : site == TsqlSiteKind.Object && AuthorizationOn(tokens, beforeWordIdx, stmtFrom) ? TsqlCatalog.AuthorizationClassKeywords : null,
            EndsOperand(tokens, beforeWordIdx, stmtFrom) && InSelectQuery(tokens, beforeWordIdx, stmtFrom),
            site == TsqlSiteKind.Expression && OpensSubquery(tokens, beforeWordIdx, stmtFrom),
            site == TsqlSiteKind.Expression ? LineKeywordsAt(text, tokens, beforeWordIdx, replaceStart, stmtFrom) : null,
            site == TsqlSiteKind.LocalVariable ? stmtScope.ExecArguments : null,
            trigger is not null);
    }

    /// <summary>
    /// Keywords listed with an expression's and ranked first: on a new line where a statement may also start, INTO after a cursor's
    /// `FETCH ... FROM c` and a query's FETCH, OPTION or FOR after `OFFSET n ROWS` (on their own line those are the only words listed,
    /// <see cref="SiteKeywordsAt"/>); and a window's ROWS or RANGE after its ORDER BY item.
    /// </summary>
    private static IReadOnlyList<string>? LineKeywordsAt(string text, IList<TSqlParserToken> tokens, int prevIdx, int wordStart, int stmtFrom)
    {
        if (prevIdx < 0 || tokens[prevIdx].Offset < stmtFrom) return null;
        var prev = tokens[prevIdx];
        var before = PrevNonTrivia(tokens, prevIdx);
        if ((IsQuotedOrPlainIdent(prev) || prev.TokenType == TSqlTokenType.Variable) && FollowsCursorFetch(tokens, before, stmtFrom)) return ["INTO"];
        if ((IsContextKeyword(prev, "ROWS") || IsContextKeyword(prev, "ROW")) && RowCountOwner(tokens, before, stmtFrom) == "OFFSET") return TsqlCatalog.OffsetTailKeywords;
        if (FrameMayOpen(tokens, prevIdx, stmtFrom)) return ["ROWS", "RANGE"];
        // CREATE INDEX ix ON dbo.T (a)⏎wh: a filtered index's WHERE, not WHILE.
        if (IndexColumnsEndAt(tokens, prevIdx, stmtFrom) is var included and not null) return included.Value ? ["WHERE", "WITH"] : ["WHERE", "INCLUDE", "WITH"];
        // A query's own last clauses after a finished one, ahead of statements that share their start (`⏎op` is OPTION, not OPEN);
        // an UPDATE, DELETE or MERGE takes OPTION too. Not inside an open CASE, whose own words come next.
        if (!StartsLineAfterValue(text, tokens, prevIdx, wordStart, stmtFrom) || OpenBlocksAt(tokens, stmtFrom, prevIdx).CaseOpen) return null;
        var head = DmlHead(tokens, stmtFrom, prevIdx);
        // A cursor's query is followed by its OPEN, not a hint; `FOR UPDATE OF a` splits a statement that is no UPDATE.
        if (head < 0 || (tokens[head].TokenType == TSqlTokenType.Declare && DeclaresCursor(tokens, head, prevIdx))
            || (PrevNonTrivia(tokens, head) is var beforeHead && beforeHead >= 0 && tokens[beforeHead].TokenType == TSqlTokenType.For)) return null;
        if (InSelectQuery(tokens, prevIdx, stmtFrom)) return ["OPTION", "FOR JSON", "FOR XML"];
        if (tokens[head].TokenType is not (TSqlTokenType.Update or TSqlTokenType.Delete or TSqlTokenType.Merge)) return null;
        // UPDATE STATISTICS and IF UPDATE(a) take no hint.
        var next = NextNonTrivia(tokens, head);
        return next >= 0 && (IsContextKeyword(tokens[next], "STATISTICS") || tokens[next].TokenType == TSqlTokenType.LeftParenthesis) ? null : ["OPTION"];
    }

    private static bool DeclaresCursor(IList<TSqlParserToken> tokens, int declare, int prevIdx)
    {
        for (var i = declare; i >= 0 && i <= prevIdx; i = NextNonTrivia(tokens, i))
            if (IsContextKeyword(tokens[i], "CURSOR")) return true;
        return false;
    }

    /// <summary>A RECEIVE, whose FROM is a queue's to read like a table's, stands after the head (`DROP TABLE #t⏎RECEIVE * FROM dbo.q`).</summary>
    private static bool ReceivesBefore(IList<TSqlParserToken> tokens, int head, int prevIdx)
    {
        for (var i = head; i >= 0 && i <= prevIdx; i = NextNonTrivia(tokens, i))
            if (IsContextKeyword(tokens[i], "RECEIVE")) return true;
        return false;
    }

    /// <summary>The statement's first token, or after a WITH's common table expressions the main statement's.</summary>
    private static int DmlHead(IList<TSqlParserToken> tokens, int stmtFrom, int prevIdx)
    {
        var first = StatementFirst(tokens, stmtFrom);
        if (first < 0 || tokens[first].TokenType != TSqlTokenType.With) return first;
        var depth = 0;
        for (var i = first + 1; i <= prevIdx; i++)
        {
            var type = tokens[i].TokenType;
            if (type == TSqlTokenType.LeftParenthesis) depth++;
            else if (type == TSqlTokenType.RightParenthesis) depth--;
            else if (depth == 0 && type is TSqlTokenType.Select or TSqlTokenType.Insert or TSqlTokenType.Update or TSqlTokenType.Delete or TSqlTokenType.Merge) return i;
        }
        return first;
    }

    /// <summary>
    /// The statement's head: its first token, or for a module's header the first token of its body (`CREATE VIEW v AS SELECT`'s
    /// SELECT). <c>SingleQuery</c>: that body is one query, after which no statement can start (a view, an inline function's RETURN).
    /// </summary>
    private static (int Head, bool SingleQuery) StatementHead(IList<TSqlParserToken> tokens, int stmtFrom, int prevIdx)
    {
        var first = StatementFirst(tokens, stmtFrom);
        if (first < 0 || first > prevIdx) return (-1, false);
        // An inline function's `AS RETURN SELECT ...`: the statement bounds start at its query.
        if (PrevNonTrivia(tokens, first) is var ret && ret >= 0 && tokens[ret].TokenType == TSqlTokenType.Return
            && PrevNonTrivia(tokens, ret) is var bodyAs && bodyAs >= 0 && tokens[bodyAs].TokenType == TSqlTokenType.As && HeaderIsFunction(tokens, bodyAs))
            return (first, true);
        if (tokens[first].TokenType is not (TSqlTokenType.Create or TSqlTokenType.Alter)) return (first, false);
        var kind = NextNonTrivia(tokens, first);
        if (kind >= 0 && tokens[kind].TokenType == TSqlTokenType.Or) kind = NextNonTrivia(tokens, NextNonTrivia(tokens, kind));
        if (kind < 0 || tokens[kind].TokenType is not (TSqlTokenType.Procedure or TSqlTokenType.Proc or TSqlTokenType.Function or TSqlTokenType.View or TSqlTokenType.Trigger))
            return (first, false);
        for (var i = kind; i >= 0 && i <= prevIdx; i = NextNonTrivia(tokens, i))
        {
            if (tokens[i].TokenType != TSqlTokenType.As || !IsModuleBodyAs(tokens, i, stmtFrom)) continue;
            var body = NextNonTrivia(tokens, i);
            if (body < 0 || body > prevIdx) return (-1, false);
            var inline = tokens[body].TokenType == TSqlTokenType.Return && tokens[kind].TokenType == TSqlTokenType.Function;
            var head = inline ? NextNonTrivia(tokens, body) : body;
            if (head >= 0 && head <= prevIdx && tokens[head].TokenType == TSqlTokenType.LeftParenthesis) head = NextNonTrivia(tokens, head);
            return (head >= 0 && head <= prevIdx ? head : -1, inline || tokens[kind].TokenType == TSqlTokenType.View);
        }
        return (-1, false);
    }

    /// <summary>`prevIdx` ends an operand: a name, a literal, a variable, a closing parenthesis, NULL, END or a niladic value.</summary>
    private static bool EndsOperand(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        if (prevIdx < 0 || tokens[prevIdx].Offset < stmtFrom || EndsTopArgument(tokens, prevIdx, stmtFrom)) return false;
        var type = tokens[prevIdx].TokenType;
        return IsQuotedOrPlainIdent(tokens[prevIdx]) || IsLiteral(type) || IsNiladicValue(type)
            || type is TSqlTokenType.Variable or TSqlTokenType.RightParenthesis or TSqlTokenType.Null or TSqlTokenType.End;
    }

    /// <summary>
    /// The word after <paramref name="prevIdx"/> is in a SELECT query at its own parenthesis level (a subquery, an INSERT's SELECT),
    /// not in an UPDATE, DELETE, SET or other statement, where no set operator can follow.
    /// </summary>
    private static bool InSelectQuery(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        // `GRANT SELECT ON t TO u`: a permission, no query.
        if (StatementFirst(tokens, stmtFrom) is var first && first >= 0 && tokens[first].TokenType is TSqlTokenType.Grant or TSqlTokenType.Deny or TSqlTokenType.Revoke) return false;
        var depth = 0;
        for (var i = prevIdx; i >= 0 && tokens[i].Offset >= stmtFrom; i--)
        {
            var type = tokens[i].TokenType;
            if (type == TSqlTokenType.RightParenthesis) depth++;
            else if (type == TSqlTokenType.LeftParenthesis) { if (depth-- == 0) return false; }
            else if (depth > 0) continue;
            else if (type == TSqlTokenType.Select) return true;
            else if (type is TSqlTokenType.Update or TSqlTokenType.Delete or TSqlTokenType.Insert or TSqlTokenType.Set or TSqlTokenType.Merge
                or TSqlTokenType.Values or TSqlTokenType.Exec or TSqlTokenType.Execute or TSqlTokenType.Declare or TSqlTokenType.If
                or TSqlTokenType.While or TSqlTokenType.Print or TSqlTokenType.Return or TSqlTokenType.Grant or TSqlTokenType.Deny or TSqlTokenType.Revoke)
                return false;
        }
        return false;
    }

    /// <summary>`prevIdx` is a `(` where a subquery may open: after IN, EXISTS, ANY, ALL, SOME, a comparison, a set operator or `(`.</summary>
    private static bool OpensSubquery(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        if (prevIdx < 0 || tokens[prevIdx].Offset < stmtFrom || tokens[prevIdx].TokenType != TSqlTokenType.LeftParenthesis) return false;
        var before = PrevNonTrivia(tokens, prevIdx);
        if (before < 0 || tokens[before].Offset < stmtFrom) return false;
        return tokens[before].TokenType is TSqlTokenType.In or TSqlTokenType.Exists or TSqlTokenType.Any or TSqlTokenType.All or TSqlTokenType.Some
            or TSqlTokenType.EqualsSign or TSqlTokenType.LessThan or TSqlTokenType.GreaterThan or TSqlTokenType.Union or TSqlTokenType.Except
            or TSqlTokenType.Intersect or TSqlTokenType.LeftParenthesis;
    }

    /// <summary>The module whose header ends at <paramref name="asIdx"/> is a function (`CREATE FUNCTION ... RETURNS TABLE AS`).</summary>
    private static bool HeaderIsFunction(IList<TSqlParserToken> tokens, int asIdx)
    {
        for (var i = PrevNonTrivia(tokens, asIdx); i >= 0; i = PrevNonTrivia(tokens, i))
        {
            var type = tokens[i].TokenType;
            if (type == TSqlTokenType.Function) return true;
            if (type is TSqlTokenType.Procedure or TSqlTokenType.Proc or TSqlTokenType.View or TSqlTokenType.Trigger or TSqlTokenType.Create
                or TSqlTokenType.Semicolon or TSqlTokenType.Go) return false;
        }
        return false;
    }

    /// <summary>
    /// What is open at the word after <paramref name="prevIdx"/>, from its statement's tokens: a CASE at the word's parenthesis
    /// level, a MERGE's top level, and whether ASC or DESC can follow (an ORDER BY at the word's level, or a key's column list).
    /// </summary>
    private static (bool CaseOpen, bool MergeOpen, bool SortsFollow) OpenBlocksAt(IList<TSqlParserToken> tokens, int stmtFrom, int prevIdx)
    {
        var first = StatementFirst(tokens, stmtFrom);
        if (first < 0 || prevIdx < first) return default;
        var cases = new Stack<int>();
        var sorts = new List<bool> { false };
        var depth = 0;
        var merge = false;
        var previous = -1;
        for (var i = first; i >= 0 && i <= prevIdx; previous = i, i = NextNonTrivia(tokens, i))
        {
            var token = tokens[i];
            var type = token.TokenType;
            if (type == TSqlTokenType.LeftParenthesis) { depth++; sorts.Add(OpensKeyColumns(tokens, i, stmtFrom)); continue; }
            if (type == TSqlTokenType.RightParenthesis) { if (depth > 0) { depth--; sorts.RemoveAt(sorts.Count - 1); } continue; }
            // A name after a dot (`t.[end]`) is no keyword.
            if (previous >= 0 && tokens[previous].TokenType == TSqlTokenType.Dot) continue;
            if (type == TSqlTokenType.Case) cases.Push(depth);
            else if (type == TSqlTokenType.End) { if (cases.Count > 0 && cases.Peek() == depth) cases.Pop(); }
            // The statement's own MERGE, not a join hint (`INNER MERGE JOIN`) or `MERGE RANGE`: first, or after a WITH's CTEs.
            else if (type == TSqlTokenType.Merge && depth == 0)
                merge = i == first || (tokens[first].TokenType == TSqlTokenType.With && tokens[previous].TokenType == TSqlTokenType.RightParenthesis);
            else if (type == TSqlTokenType.By && previous >= 0 && tokens[previous].TokenType == TSqlTokenType.Order) sorts[depth] = true;
            // A word that starts a sort item (`ORDER BY rows`, `, offset`) is a column, not the clause's end.
            else if (previous >= 0 && tokens[previous].TokenType is TSqlTokenType.By or TSqlTokenType.Comma) { }
            else if (type is TSqlTokenType.Select or TSqlTokenType.From or TSqlTokenType.Where or TSqlTokenType.Group or TSqlTokenType.Having
                or TSqlTokenType.Union or TSqlTokenType.Except or TSqlTokenType.Intersect or TSqlTokenType.Option or TSqlTokenType.For
                || IsContextKeyword(token, "OFFSET") || IsContextKeyword(token, "ROWS") || IsContextKeyword(token, "RANGE"))
                sorts[depth] = false;
        }
        return (cases.Count > 0 && cases.Peek() == depth, merge && depth == 0, sorts[depth]);
    }

    /// <summary>`open` opens a key's or an index's column list, whose columns may be sorted: `PRIMARY KEY (`, `UNIQUE (`,
    /// `CLUSTERED (`, `CREATE INDEX ix ON dbo.T (`.</summary>
    private static bool OpensKeyColumns(IList<TSqlParserToken> tokens, int open, int stmtFrom)
    {
        var before = PrevNonTrivia(tokens, open);
        if (before < 0 || tokens[before].Offset < stmtFrom) return false;
        var type = tokens[before].TokenType;
        if (type is TSqlTokenType.Unique or TSqlTokenType.Clustered or TSqlTokenType.NonClustered) return true;
        if (type == TSqlTokenType.Key) { var primary = PrevNonTrivia(tokens, before); return primary >= 0 && tokens[primary].TokenType == TSqlTokenType.Primary; }
        // A table's inline index: `INDEX ix (`.
        if (IsQuotedOrPlainIdent(tokens[before]) && PrevNonTrivia(tokens, before) is var index && index >= 0 && tokens[index].TokenType == TSqlTokenType.Index) return true;
        var at = before;
        while (at >= 0 && tokens[at].Offset >= stmtFrom && (IsQuotedOrPlainIdent(tokens[at]) || tokens[at].TokenType == TSqlTokenType.Dot)) at = PrevNonTrivia(tokens, at);
        if (at == before || at < 0 || tokens[at].Offset < stmtFrom || tokens[at].TokenType != TSqlTokenType.On) return false;
        for (var i = PrevNonTrivia(tokens, at); i >= 0 && tokens[i].Offset >= stmtFrom; i = PrevNonTrivia(tokens, i))
            if (tokens[i].TokenType == TSqlTokenType.Index) return true;
        return false;
    }

    /// <summary>A type site where TABLE may be written: a declared variable's (`DECLARE @t |`), a function's returned table (`RETURNS @t |`),
    /// or an inline function's (`RETURNS |`).</summary>
    private static bool TakesTableType(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        if (prevIdx < 0) return false;
        // An inline function's `RETURNS TABLE`.
        if (string.Equals(tokens[prevIdx].Text, "RETURNS", StringComparison.OrdinalIgnoreCase)) return ClosesRoutineParameters(tokens, PrevNonTrivia(tokens, prevIdx), stmtFrom);
        var variable = tokens[prevIdx].TokenType == TSqlTokenType.As ? PrevNonTrivia(tokens, prevIdx) : prevIdx;
        if (variable < 0 || tokens[variable].TokenType != TSqlTokenType.Variable) return false;
        return IsDeclareVariableAt(tokens, variable) || (variable == prevIdx && ReturnsVariableAt(tokens, variable, stmtFrom));
    }

    /// <summary>`varIdx` names a multi-statement function's returned table: `CREATE FUNCTION dbo.f () RETURNS @t`.</summary>
    private static bool ReturnsVariableAt(IList<TSqlParserToken> tokens, int varIdx, int stmtFrom)
    {
        var returns = PrevNonTrivia(tokens, varIdx);
        return returns >= 0 && tokens[returns].Offset >= stmtFrom && string.Equals(tokens[returns].Text, "RETURNS", StringComparison.OrdinalIgnoreCase)
            && ClosesRoutineParameters(tokens, PrevNonTrivia(tokens, returns), stmtFrom);
    }

    /// <summary>`idx` is inside a CASE expression open at its own parenthesis level (`CASE WHEN a = 1 THEN b ELSE |`).</summary>
    private static bool InOpenCase(IList<TSqlParserToken> tokens, int idx, int stmtFrom)
    {
        var depth = 0;
        var ends = 0;
        for (var i = idx; i >= 0 && tokens[i].Offset >= stmtFrom; i--)
        {
            var t = tokens[i].TokenType;
            if (t == TSqlTokenType.RightParenthesis) depth++;
            else if (t == TSqlTokenType.LeftParenthesis) { if (depth-- == 0) return false; }
            else if (depth > 0) continue;
            else if (t == TSqlTokenType.End) ends++;
            else if (t == TSqlTokenType.Case && ends-- == 0) return true;
        }
        return false;
    }

    /// <summary>
    /// The keywords that alone can follow <paramref name="prevIdx"/>, or null where more can go: a DML trigger's events after FOR,
    /// AFTER, INSTEAD OF or a comma between them (none for a DDL trigger's, whose events are other names); ROWS after OFFSET's or
    /// FETCH's count, FETCH after `OFFSET n ROWS`, NEXT after that FETCH and ONLY after its count's ROWS; a foreign key's events
    /// after its ON and their actions; SELECT after a set operator; INTO after a cursor's `FETCH ... FROM c`; and an INSERT's
    /// source after its target and column list; also each statement's own words (<see cref="StatementKeywordsAt"/>, <see cref="CommandKeywordsAt"/>).
    /// </summary>
    private static IReadOnlyList<string>? SiteKeywordsAt(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom, bool wordStartsLine)
    {
        if (prevIdx < 0 || tokens[prevIdx].Offset < stmtFrom) return null;
        var prev = tokens[prevIdx];
        var type = prev.TokenType;
        var before = PrevNonTrivia(tokens, prevIdx);
        var beforeType = before >= 0 && tokens[before].Offset >= stmtFrom ? tokens[before].TokenType : TSqlTokenType.None;
        if (NameOnlyAt(tokens, prevIdx, stmtFrom, wordStartsLine)) return [];
        if (TransactionNameAt(tokens, prevIdx, stmtFrom, wordStartsLine) is { } transaction) return transaction;
        if (PrincipalTailAt(tokens, prevIdx, stmtFrom, wordStartsLine) is { } principal) return principal;
        if (SetOptionValuesAt(tokens, prevIdx, stmtFrom, wordStartsLine) is { } values) return values;
        if (StatementKeywordsAt(tokens, prevIdx, stmtFrom) is { } statementWords) return statementWords;
        if (CommandKeywordsAt(tokens, prevIdx, stmtFrom, wordStartsLine) is { } commandWords) return commandWords;
        if (WindowFrameKeywordsAt(tokens, prevIdx, stmtFrom) is { } frame) return frame;
        if (TriggerEventsAt(tokens, prevIdx, stmtFrom) is { } events) return events;
        // REFERENCES t (a) ON |, ON DELETE |, ON DELETE NO |
        if (type == TSqlTokenType.On && FollowsReferences(tokens, prevIdx, stmtFrom)) return TsqlCatalog.ReferentialEventKeywords;
        if (type is TSqlTokenType.Delete or TSqlTokenType.Update && beforeType == TSqlTokenType.On && FollowsReferences(tokens, before, stmtFrom))
            return TsqlCatalog.ReferentialActionKeywords;
        if (IsContextKeyword(prev, "NO") && beforeType is TSqlTokenType.Delete or TSqlTokenType.Update && PrevNonTrivia(tokens, before) is var on && on >= 0
            && tokens[on].TokenType == TSqlTokenType.On && FollowsReferences(tokens, on, stmtFrom))
            return ["ACTION"];
        if (type == TSqlTokenType.Set && beforeType is TSqlTokenType.Delete or TSqlTokenType.Update && PrevNonTrivia(tokens, before) is var setOn && setOn >= 0
            && tokens[setOn].TokenType == TSqlTokenType.On && FollowsReferences(tokens, setOn, stmtFrom))
            return ["NULL", "DEFAULT"];
        // A cursor's FETCH |: its direction, or FROM
        if (type == TSqlTokenType.Fetch && StatementFirst(tokens, stmtFrom) == prevIdx) return TsqlCatalog.CursorFetchKeywords;
        // OFFSET n |, OFFSET n ROWS |, OFFSET n ROWS FETCH |, FETCH NEXT n |, FETCH NEXT n ROWS |
        if (RowCountOwner(tokens, prevIdx, stmtFrom) is not null) return TsqlCatalog.RowCountKeywords;
        // After `OFFSET n ROWS` the query may end: a new line may start a statement (FETCH is one too), so all of those are listed.
        if (IsContextKeyword(prev, "ROWS") || IsContextKeyword(prev, "ROW"))
            return RowCountOwner(tokens, before, stmtFrom) switch { "OFFSET" => wordStartsLine ? null : TsqlCatalog.OffsetTailKeywords, "FETCH" => ["ONLY"], _ => null };
        if (type == TSqlTokenType.Fetch && (IsContextKeyword(tokens[Math.Max(before, 0)], "ROWS") || IsContextKeyword(tokens[Math.Max(before, 0)], "ROW"))
            && before >= 0 && RowCountOwner(tokens, PrevNonTrivia(tokens, before), stmtFrom) == "OFFSET")
            return ["NEXT", "FIRST"];
        // UNION |, UNION ALL |, EXCEPT |, INTERSECT |
        if (type == TSqlTokenType.Union) return TsqlCatalog.UnionOperandKeywords;
        if (type is TSqlTokenType.Except or TSqlTokenType.Intersect || (type == TSqlTokenType.All && beforeType == TSqlTokenType.Union))
            return TsqlCatalog.SetOperandKeywords;
        // FETCH NEXT FROM c |
        if ((IsQuotedOrPlainIdent(prev) || type == TSqlTokenType.Variable) && FollowsCursorFetch(tokens, before, stmtFrom)) return wordStartsLine ? null : ["INTO"];
        return InsertSourcesAt(tokens, prevIdx, stmtFrom);
    }

    /// <summary>
    /// What the SET statement starting at <paramref name="setIdx"/> belongs to: the bounds split `ALTER DATABASE db SET ...` and
    /// `ALTER TABLE dbo.T SET (...)` at SET, so a SET right after such a name (at most three parts, or CURRENT) is that ALTER's.
    /// </summary>
    private static TSqlTokenType AlteredBeforeSet(IList<TSqlParserToken> tokens, int setIdx)
    {
        var at = PrevNonTrivia(tokens, setIdx);
        if (at < 0) return TSqlTokenType.None;
        // ALTER DATABASE SCOPED CONFIGURATION [FOR SECONDARY] SET: its own options, neither a session's nor a database's (reported as TABLE).
        if (IsScopedConfigurationSet(tokens, setIdx)) return TSqlTokenType.Table;
        if (IsWord(tokens, at, "CURRENT")) at = PrevNonTrivia(tokens, at);
        else
            for (var parts = 0; ; parts++)
            {
                if (parts == 3 || at < 0 || !IsQuotedOrPlainIdent(tokens[at])) return TSqlTokenType.None;
                at = PrevNonTrivia(tokens, at);
                if (at < 0 || tokens[at].TokenType != TSqlTokenType.Dot) break;
                at = PrevNonTrivia(tokens, at);
            }
        return at >= 0 && tokens[at].TokenType is TSqlTokenType.Database or TSqlTokenType.Table && PrevNonTrivia(tokens, at) is var alter && alter >= 0
            && tokens[alter].TokenType == TSqlTokenType.Alter ? tokens[at].TokenType : TSqlTokenType.None;
    }

    /// <summary>
    /// The ON at <paramref name="onIdx"/> names an index's, a trigger's or statistics' table: `CREATE INDEX ix ON`, `DROP INDEX IF EXISTS ix ON`,
    /// `CREATE TRIGGER dbo.tr ON`, `ENABLE TRIGGER a, b ON`, `ALTER INDEX ALL ON`, `CREATE FULLTEXT INDEX ON`, `CREATE STATISTICS st ON`.
    /// </summary>
    private static bool OnNamesTable(IList<TSqlParserToken> tokens, int onIdx, int stmtFrom) => OnOwnerKind(tokens, onIdx, stmtFrom) >= 0;

    /// <summary>
    /// The INDEX, TRIGGER or STATISTICS a DDL statement's ON belongs to, or -1: never `SET STATISTICS IO ON` or a join on a table named Statistics.
    /// </summary>
    private static int OnOwnerKind(IList<TSqlParserToken> tokens, int onIdx, int stmtFrom)
    {
        bool Within(int i) => i >= 0 && tokens[i].Offset >= stmtFrom;
        bool IsKind(int i)
        {
            if (!Within(i)) return false;
            var verb = PrevNonTrivia(tokens, i);
            if (IsWord(tokens, i, "STATISTICS")) return Within(verb) && tokens[verb].TokenType == TSqlTokenType.Create;
            if (tokens[i].TokenType == TSqlTokenType.Index)
                while (Within(verb) && (tokens[verb].TokenType is TSqlTokenType.Unique or TSqlTokenType.Clustered or TSqlTokenType.NonClustered or TSqlTokenType.Primary
                    || IsWord(tokens, verb, "XML") || IsWord(tokens, verb, "COLUMNSTORE") || IsWord(tokens, verb, "SPATIAL") || IsWord(tokens, verb, "FULLTEXT")
                    || IsWord(tokens, verb, "JSON") || IsWord(tokens, verb, "VECTOR") || IsWord(tokens, verb, "SELECTIVE")))
                    verb = PrevNonTrivia(tokens, verb);
            else if (tokens[i].TokenType != TSqlTokenType.Trigger) return false;
            return Within(verb) && (tokens[verb].TokenType is TSqlTokenType.Create or TSqlTokenType.Alter or TSqlTokenType.Drop
                || IsWord(tokens, verb, "ENABLE") || IsWord(tokens, verb, "DISABLE"));
        }
        var at = PrevNonTrivia(tokens, onIdx);
        // CREATE FULLTEXT INDEX ON: the index has no name.
        if (IsKind(at)) return tokens[at].TokenType == TSqlTokenType.Index ? at : -1;
        if (Within(at) && tokens[at].TokenType == TSqlTokenType.All) return IsKind(PrevNonTrivia(tokens, at)) ? PrevNonTrivia(tokens, at) : -1;
        while (Within(at) && IsQuotedOrPlainIdent(tokens[at]))
        {
            // A dotted name, then a comma list of them.
            var before = PrevNonTrivia(tokens, at);
            while (Within(before) && tokens[before].TokenType == TSqlTokenType.Dot && PrevNonTrivia(tokens, before) is var part && Within(part) && IsQuotedOrPlainIdent(tokens[part]))
                before = PrevNonTrivia(tokens, part);
            if (Within(before) && tokens[before].TokenType == TSqlTokenType.Comma) { at = PrevNonTrivia(tokens, before); continue; }
            // DROP INDEX ix1 ON dbo.T, ix2 ON: the list's earlier ON decides.
            if (Within(before) && tokens[before].TokenType == TSqlTokenType.On) return OnOwnerKind(tokens, before, stmtFrom);
            if (Within(before) && tokens[before].TokenType == TSqlTokenType.Exists && PrevNonTrivia(tokens, before) is var ifIdx && Within(ifIdx) && tokens[ifIdx].TokenType == TSqlTokenType.If)
                before = PrevNonTrivia(tokens, ifIdx);
            return IsKind(before) ? before : -1;
        }
        return -1;
    }

    /// <summary>
    /// <paramref name="prevIdx"/> closes a CREATE INDEX's key columns (false) or its INCLUDE list (true); otherwise null. Statistics'
    /// columns are reported as an INCLUDE list's, since they take no INCLUDE.
    /// </summary>
    private static bool? IndexColumnsEndAt(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        if (tokens[prevIdx].TokenType != TSqlTokenType.RightParenthesis || !StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Create)) return null;
        var open = MatchingOpenParen(tokens, prevIdx, stmtFrom);
        if (open < 0) return null;
        var at = PrevNonTrivia(tokens, open);
        if (IsWord(tokens, at, "INCLUDE")) return IndexColumnsEndAt(tokens, PrevNonTrivia(tokens, at), stmtFrom) == false ? true : null;
        while (at >= 0 && tokens[at].Offset >= stmtFrom && IsQuotedOrPlainIdent(tokens[at]) && PrevNonTrivia(tokens, at) is var dot && dot >= 0 && tokens[dot].TokenType == TSqlTokenType.Dot)
            at = PrevNonTrivia(tokens, dot);
        if (at < 0 || !IsQuotedOrPlainIdent(tokens[at])) return null;
        var on = PrevNonTrivia(tokens, at);
        if (on < 0 || tokens[on].Offset < stmtFrom || tokens[on].TokenType != TSqlTokenType.On) return null;
        var kind = OnOwnerKind(tokens, on, stmtFrom);
        return kind < 0 || tokens[kind].TokenType == TSqlTokenType.Trigger ? null : tokens[kind].TokenType != TSqlTokenType.Index;
    }

    /// <summary>The ON belongs to a trigger (`CREATE TRIGGER tr ON`) or an event notification (`CREATE EVENT NOTIFICATION n ON`).</summary>
    private static bool TriggerOn(IList<TSqlParserToken> tokens, int onIdx)
    {
        var at = PrevNonTrivia(tokens, onIdx);
        while (at >= 0 && !IsWord(tokens, at, "NOTIFICATION") && (IsQuotedOrPlainIdent(tokens[at]) || tokens[at].TokenType is TSqlTokenType.Dot or TSqlTokenType.All or TSqlTokenType.Comma))
            at = PrevNonTrivia(tokens, at);
        return at >= 0 && (tokens[at].TokenType == TSqlTokenType.Trigger || IsWord(tokens, at, "NOTIFICATION"));
    }

    /// <summary>
    /// The statement whose WITH options <paramref name="prevIdx"/> stands in: "STATISTICS", "LOGIN", "USER" or "APPLICATION ROLE", or null. The WITH may be
    /// the statement's own first token (the bounds split at a WITH); only option words may stand between it and <paramref name="prevIdx"/>,
    /// and no other statement between its owner and it (`ALTER LOGIN app ENABLE⏎RAISERROR ('x', 16, 1) WITH |` is RAISERROR's).
    /// </summary>
    private static string? OptionsWith(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        var with = prevIdx;
        for (var steps = 0; with >= 0 && tokens[with].TokenType != TSqlTokenType.With; with = PrevNonTrivia(tokens, with), steps++)
        {
            var t = tokens[with].TokenType;
            if (steps > 64 || !(IsQuotedOrPlainIdent(tokens[with]) || IsLiteral(t) || t is TSqlTokenType.Comma or TSqlTokenType.EqualsSign or TSqlTokenType.On
                || IsContextKeyword(tokens[with], "OFF") || IsContextKeyword(tokens[with], "PERCENT") || IsContextKeyword(tokens[with], "ROWS"))
                // Another statement's opening word that reads as a name (`... WITH NAME = n⏎THROW 50000, |`), unless it is an option's value (`NAME = Send`).
                || (StatementWordNames.Contains(tokens[with].Text) && !(PrevNonTrivia(tokens, with) is var value && value >= 0 && tokens[value].TokenType == TSqlTokenType.EqualsSign)))
                return null;
        }
        if (with < 0 || InnermostOpenParen(tokens, prevIdx + 1, stmtFrom) >= 0) return null;
        var depth = 0;
        for (var (i, steps) = (PrevNonTrivia(tokens, with), 0); i >= 0 && steps < 256; i = PrevNonTrivia(tokens, i), steps++)
        {
            var t = tokens[i].TokenType;
            if (t == TSqlTokenType.RightParenthesis) { depth++; continue; }
            if (t == TSqlTokenType.LeftParenthesis) { depth--; continue; }
            if (t == TSqlTokenType.Semicolon || depth != 0) { if (t == TSqlTokenType.Semicolon) return null; continue; }
            var verb = PrevNonTrivia(tokens, i);
            var verbType = verb >= 0 ? tokens[verb].TokenType : TSqlTokenType.None;
            // The owner's own name (`CREATE USER send FOR LOGIN send`) is no other statement's word; after `WITHOUT LOGIN` the next word is.
            if (verb >= 0 && (IsWord(tokens, verb, "LOGIN") || verbType == TSqlTokenType.User || IsWord(tokens, verb, "STATISTICS"))
                && PrevNonTrivia(tokens, verb) is var nameOwner && nameOwner >= 0
                && tokens[nameOwner].TokenType is TSqlTokenType.Create or TSqlTokenType.Alter or TSqlTokenType.Update or TSqlTokenType.For or TSqlTokenType.From) continue;
            // An application role's name (`ALTER APPLICATION ROLE r WITH`).
            if (IsWord(tokens, verb, "ROLE") && IsWord(tokens, PrevNonTrivia(tokens, verb), "APPLICATION")) continue;
            if (IsWord(tokens, i, "ROLE") && IsWord(tokens, verb, "APPLICATION") && PrevNonTrivia(tokens, verb) is var roleOwner && roleOwner >= 0
                && tokens[roleOwner].TokenType is TSqlTokenType.Create or TSqlTokenType.Alter)
                return tokens[roleOwner].TokenType == TSqlTokenType.Create ? "CREATE APPLICATION ROLE" : "APPLICATION ROLE";
            // A dotted or called name (`dbo.send`, `send.x`) is no statement word.
            var named = verbType == TSqlTokenType.Dot || (NextNonTrivia(tokens, i) is var after && after >= 0 && tokens[after].TokenType is TSqlTokenType.Dot or TSqlTokenType.LeftParenthesis);
            if (IsWord(tokens, i, "STATISTICS") && verbType is TSqlTokenType.Create or TSqlTokenType.Update) return "STATISTICS";
            if (IsWord(tokens, i, "LOGIN") && verbType is TSqlTokenType.Create or TSqlTokenType.Alter) return "LOGIN";
            if (t == TSqlTokenType.User && verbType is TSqlTokenType.Create or TSqlTokenType.Alter) return "USER";
            // Another statement's word: RAISERROR, THROW, DBCC, BACKUP, SELECT and the like.
            if ((!named && (IsContextKeyword(tokens[i], "THROW") || IsContextKeyword(tokens[i], "GO") || IsContextKeyword(tokens[i], "REVERT")
                    || IsContextKeyword(tokens[i], "RECONFIGURE") || IsContextKeyword(tokens[i], "SHUTDOWN") || IsContextKeyword(tokens[i], "CHECKPOINT")
                    || IsContextKeyword(tokens[i], "SEND") || IsContextKeyword(tokens[i], "RECEIVE")))
                // SAVE and WAITFOR are reserved, never a name (`WAITFOR (RECEIVE ...)`).
                || IsContextKeyword(tokens[i], "SAVE") || IsContextKeyword(tokens[i], "WAITFOR") || t is TSqlTokenType.Commit or TSqlTokenType.Rollback or TSqlTokenType.Return or TSqlTokenType.Break or TSqlTokenType.Continue or TSqlTokenType.GoTo or TSqlTokenType.Label
                || t is TSqlTokenType.End or TSqlTokenType.Open or TSqlTokenType.Close or TSqlTokenType.Fetch or TSqlTokenType.Deallocate || t is TSqlTokenType.Raiserror or TSqlTokenType.Dbcc or TSqlTokenType.Backup or TSqlTokenType.Restore or TSqlTokenType.Select
                or TSqlTokenType.Insert or TSqlTokenType.Delete or TSqlTokenType.Merge or TSqlTokenType.Exec or TSqlTokenType.Execute or TSqlTokenType.Declare
                or TSqlTokenType.If or TSqlTokenType.While or TSqlTokenType.Begin or TSqlTokenType.Print or TSqlTokenType.Kill or TSqlTokenType.Set
                or TSqlTokenType.Grant or TSqlTokenType.Deny or TSqlTokenType.Revoke or TSqlTokenType.Truncate or TSqlTokenType.Use)
                return null;
            if (t is TSqlTokenType.Create or TSqlTokenType.Alter or TSqlTokenType.Drop or TSqlTokenType.Update) return null;
        }
        return null;
    }

    /// <summary>The values a scoped configuration option takes after its `=`; null for a number.</summary>
    private static IReadOnlyList<string>? ScopedConfigurationValues(string option) => option switch
    {
        "ELEVATE_ONLINE" or "ELEVATE_RESUMABLE" => ["OFF", "WHEN_SUPPORTED", "FAIL_UNSUPPORTED"],
        "LEGACY_CARDINALITY_ESTIMATION" or "PARAMETER_SNIFFING" or "QUERY_OPTIMIZER_HOTFIXES" => ["ON", "OFF", "PRIMARY"],
        "MAXDOP" => null,
        _ when TsqlCatalog.ScopedConfigurationKeywords.Contains(option) => ["ON", "OFF"],
        _ => null
    };

    /// <summary>A token of <paramref name="type"/> stands outside every parenthesis between <paramref name="from"/> and <paramref name="to"/>.</summary>
    private static bool StatementHasTopLevel(IList<TSqlParserToken> tokens, int from, int to, TSqlTokenType type)
    {
        var depth = 0;
        for (var i = from; i >= 0 && i <= to; i = NextNonTrivia(tokens, i))
        {
            var t = tokens[i].TokenType;
            if (t == TSqlTokenType.LeftParenthesis) depth++;
            else if (t == TSqlTokenType.RightParenthesis) depth--;
            else if (depth == 0 && t == type) return true;
        }
        return false;
    }

    private static bool IsScopedConfigurationSet(IList<TSqlParserToken> tokens, int setIdx)
    {
        var at = PrevNonTrivia(tokens, setIdx);
        if (IsWord(tokens, at, "SECONDARY")) at = PrevNonTrivia(tokens, PrevNonTrivia(tokens, at));
        return IsWord(tokens, at, "CONFIGURATION") && IsWord(tokens, PrevNonTrivia(tokens, at), "SCOPED");
    }

    private static bool IsWord(IList<TSqlParserToken> tokens, int index, string word) =>
        index >= 0 && string.Equals(tokens[index].Text, word, StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Only a name can go here, never an expression, so nothing is listed: a cursor after OPEN, CLOSE, DEALLOCATE, DECLARE or a
    /// FETCH's FROM, a label after GOTO, a principal after GRANT's TO, REVOKE's FROM, AUTHORIZATION or ALTER ROLE's ADD or DROP
    /// MEMBER, a name after `DEFAULT_SCHEMA =`, `DEFAULT_DATABASE =`, `LOGIN =` or `NAME =` in a CREATE or ALTER, the name a CREATE,
    /// ALTER or DROP of a schema, database, role, user, login, view, procedure, function, trigger or statistics takes, BACKUP's and
    /// RESTORE's database, ENABLE or DISABLE TRIGGER's trigger, and ALTER TABLE's DROP COLUMN or DROP CONSTRAINT; also each later
    /// item of such a comma list. Null when a transaction's name is on TRAN's line: ELSE and END may still follow there.
    /// </summary>
    private static bool NameOnlyAt(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom, bool wordStartsLine)
    {
        bool Within(int i) => i >= 0 && tokens[i].Offset >= stmtFrom;
        var first = StatementFirst(tokens, stmtFrom);
        var head = first >= 0 ? tokens[first].TokenType : TSqlTokenType.None;
        // A later item of a list of names (`TO app, |`, `DROP COLUMN a, |`): judge the place its first item takes.
        if (tokens[prevIdx].TokenType == TSqlTokenType.Comma && head is not (TSqlTokenType.Select or TSqlTokenType.Insert or TSqlTokenType.Update
            or TSqlTokenType.Delete or TSqlTokenType.Merge or TSqlTokenType.With or TSqlTokenType.Set or TSqlTokenType.Declare))
        {
            // Each item may be a dotted name (`DROP VIEW dbo.a, |`).
            // PUBLIC is a principal's name too (`TO public, |`).
            bool IsName(int at) => IsQuotedOrPlainIdent(tokens[at]) || IsContextKeyword(tokens[at], "PUBLIC");
            int NameStart(int end)
            {
                var at = end;
                while (Within(at) && IsQuotedOrPlainIdent(tokens[at]) && PrevNonTrivia(tokens, at) is var dot && Within(dot) && tokens[dot].TokenType == TSqlTokenType.Dot)
                    at = PrevNonTrivia(tokens, dot);
                return at;
            }
            var item = NameStart(PrevNonTrivia(tokens, prevIdx));
            while (Within(item) && IsName(item) && PrevNonTrivia(tokens, item) is var comma && Within(comma)
                && tokens[comma].TokenType == TSqlTokenType.Comma)
                item = NameStart(PrevNonTrivia(tokens, comma));
            if (!Within(item) || !IsName(item) || PrevNonTrivia(tokens, item) is var listOwner && !Within(listOwner)) return false;
            // An option's value (`DEFAULT_SCHEMA = dbo, |`) ends it; the next option follows.
            if (tokens[listOwner].TokenType is TSqlTokenType.Comma or TSqlTokenType.EqualsSign) return false;
            // DROP INDEX ix ON dbo.T, |: the next index's name
            if (tokens[listOwner].TokenType == TSqlTokenType.On && head == TSqlTokenType.Drop) return true;
            // ENABLE TRIGGER a, |; DROP TABLE [IF EXISTS] dbo.a, |
            var ownerBefore = PrevNonTrivia(tokens, listOwner);
            if (tokens[listOwner].TokenType == TSqlTokenType.Trigger && (IsWord(tokens, ownerBefore, "ENABLE") || IsWord(tokens, ownerBefore, "DISABLE"))) return true;
            var tableOwner = tokens[listOwner].TokenType == TSqlTokenType.Exists && Within(ownerBefore) && tokens[ownerBefore].TokenType == TSqlTokenType.If
                ? PrevNonTrivia(tokens, ownerBefore) : listOwner;
            if (Within(tableOwner) && tokens[tableOwner].TokenType == TSqlTokenType.Table && head == TSqlTokenType.Drop) return true;
            return NameOnlyAt(tokens, listOwner, stmtFrom, wordStartsLine);
        }
        var type = tokens[prevIdx].TokenType;
        var owner = IsContextKeyword(tokens[prevIdx], "GLOBAL") ? PrevNonTrivia(tokens, prevIdx) : prevIdx;
        if (Within(owner) && owner == first && tokens[owner].TokenType is TSqlTokenType.Open or TSqlTokenType.Close or TSqlTokenType.Deallocate or TSqlTokenType.Declare) return true;
        if (Within(owner) && tokens[owner].TokenType == TSqlTokenType.From && head == TSqlTokenType.Fetch) return true;
        // ALTER AUTHORIZATION takes ON, not a principal.
        if (type == TSqlTokenType.GoTo || (type == TSqlTokenType.Authorization && !(Within(PrevNonTrivia(tokens, prevIdx)) && PrevNonTrivia(tokens, prevIdx) == first && head == TSqlTokenType.Alter)))
            return true;
        // ON QUEUE |, CREATE QUEUE |: a queue's name
        if (IsContextKeyword(tokens[prevIdx], "QUEUE") && PrevNonTrivia(tokens, prevIdx) is var queueOwner && Within(queueOwner)
            && ((queueOwner == first && tokens[queueOwner].TokenType is TSqlTokenType.Create or TSqlTokenType.Alter or TSqlTokenType.Drop)
                || (tokens[queueOwner].TokenType == TSqlTokenType.On && head is TSqlTokenType.Create or TSqlTokenType.Drop
                    && (IsWord(tokens, NextNonTrivia(tokens, first), "SERVICE") || IsWord(tokens, NextNonTrivia(tokens, NextNonTrivia(tokens, first)), "NOTIFICATION")))))
            return true;
        // CREATE FULLTEXT INDEX ON t (a) KEY INDEX |, KEY INDEX pk ON |: the unique index's name, then the full-text catalogue's.
        if (type == TSqlTokenType.Index && PrevNonTrivia(tokens, prevIdx) is var keyAt && Within(keyAt) && IsContextKeyword(tokens[keyAt], "KEY")) return true;
        if (type == TSqlTokenType.On && PrevNonTrivia(tokens, prevIdx) is var keyIndexName && Within(keyIndexName) && IsQuotedOrPlainIdent(tokens[keyIndexName])
            && PrevNonTrivia(tokens, keyIndexName) is var keyIndex && Within(keyIndex) && tokens[keyIndex].TokenType == TSqlTokenType.Index && IsWord(tokens, PrevNonTrivia(tokens, keyIndex), "KEY"))
            return true;
        var before = PrevNonTrivia(tokens, prevIdx);
        var beforeType = Within(before) ? tokens[before].TokenType : TSqlTokenType.None;
        if (IsContextKeyword(tokens[prevIdx], "MEMBER") && head == TSqlTokenType.Alter && beforeType is TSqlTokenType.Add or TSqlTokenType.Drop) return true;
        if (head is TSqlTokenType.Grant or TSqlTokenType.Deny or TSqlTokenType.Revoke && type is TSqlTokenType.To or TSqlTokenType.From) return true;
        // GRANT SELECT ON SCHEMA::|, GRANT SELECT (|, GRANT SELECT (a, |: a securable's or a column's name
        if (head is TSqlTokenType.Grant or TSqlTokenType.Deny or TSqlTokenType.Revoke
            && (type == TSqlTokenType.DoubleColon || (type is TSqlTokenType.LeftParenthesis or TSqlTokenType.Comma && InnermostOpenParen(tokens, prevIdx + 1, stmtFrom) >= 0)))
            return true;
        if (type == TSqlTokenType.EqualsSign && head is TSqlTokenType.Create or TSqlTokenType.Alter
            && (IsWord(tokens, before, "DEFAULT_SCHEMA") || IsWord(tokens, before, "DEFAULT_DATABASE") || IsWord(tokens, before, "LOGIN") || IsWord(tokens, before, "NAME"))
            && NextNonTrivia(tokens, first) is var principalKind && principalKind >= 0
            && (IsWord(tokens, principalKind, "USER") || IsWord(tokens, principalKind, "LOGIN") || IsWord(tokens, principalKind, "ROLE")
                || IsWord(tokens, principalKind, "APPLICATION") || IsWord(tokens, principalKind, "DATABASE"))
            && PrevNonTrivia(tokens, before) is var optionOwner && Within(optionOwner)
            && (tokens[optionOwner].TokenType is TSqlTokenType.With or TSqlTokenType.Comma or TSqlTokenType.LeftParenthesis || IsWord(tokens, optionOwner, "MODIFY"))
            && InnermostOpenParen(tokens, before, stmtFrom) is var optionParen && (optionParen < 0 || IsWord(tokens, principalKind, "DATABASE")))
            return true;
        // CREATE SCHEMA |, CREATE OR ALTER VIEW |, DROP DATABASE IF EXISTS |, BACKUP LOG |, ALTER TABLE t DROP COLUMN |
        var named = prevIdx;
        if (type == TSqlTokenType.Exists && beforeType == TSqlTokenType.If) named = PrevNonTrivia(tokens, before);
        if (!Within(named)) return false;
        var kindOwner = PrevNonTrivia(tokens, named);
        // CREATE UNIQUE NONCLUSTERED INDEX |
        if (tokens[named].TokenType == TSqlTokenType.Index)
            while (Within(kindOwner) && (tokens[kindOwner].TokenType is TSqlTokenType.Unique or TSqlTokenType.Clustered or TSqlTokenType.NonClustered
                or TSqlTokenType.Primary || IsWord(tokens, kindOwner, "COLUMNSTORE") || IsWord(tokens, kindOwner, "SPATIAL") || IsWord(tokens, kindOwner, "XML")
                || IsWord(tokens, kindOwner, "JSON") || IsWord(tokens, kindOwner, "VECTOR") || IsWord(tokens, kindOwner, "SELECTIVE")))
                kindOwner = PrevNonTrivia(tokens, kindOwner);
        if (Within(kindOwner) && tokens[kindOwner].TokenType == TSqlTokenType.Alter && PrevNonTrivia(tokens, kindOwner) is var or && Within(or)
            && tokens[or].TokenType == TSqlTokenType.Or)
            kindOwner = PrevNonTrivia(tokens, or);
        if (kindOwner == first && head is TSqlTokenType.Create or TSqlTokenType.Alter or TSqlTokenType.Drop
            && (IsWord(tokens, named, "SCHEMA") || IsWord(tokens, named, "DATABASE") || IsWord(tokens, named, "ROLE") || IsWord(tokens, named, "USER")
                || IsWord(tokens, named, "LOGIN") || IsWord(tokens, named, "STATISTICS")
                // A module the catalogue lists (ALTER PROCEDURE's existing procedures) stays an object site.
                || (tokens[named].TokenType is TSqlTokenType.View or TSqlTokenType.Procedure or TSqlTokenType.Proc or TSqlTokenType.Function or TSqlTokenType.Trigger
                    && !IsObjectPositionBefore(tokens, prevIdx, stmtFrom))
                // An index's name, except ALTER INDEX's (which may be ALL).
                || (tokens[named].TokenType == TSqlTokenType.Index && head != TSqlTokenType.Alter && !IsObjectPositionBefore(tokens, prevIdx, stmtFrom))))
            return true;
        if (kindOwner == first && head is TSqlTokenType.Backup or TSqlTokenType.Restore && (IsWord(tokens, named, "DATABASE") || IsWord(tokens, named, "LOG"))) return true;
        return head == TSqlTokenType.Alter && tokens[named].TokenType is TSqlTokenType.Column or TSqlTokenType.Constraint && Within(kindOwner)
            && tokens[kindOwner].TokenType is TSqlTokenType.Drop or TSqlTokenType.Comma;
    }

    /// <summary>
    /// After a transaction's name on BEGIN, COMMIT, ROLLBACK or SAVE TRAN's line: ELSE or END inside an IF or a block, else nothing.
    /// </summary>
    private static IReadOnlyList<string>? TransactionNameAt(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom, bool wordStartsLine)
    {
        if (wordStartsLine || tokens[prevIdx].TokenType is not (TSqlTokenType.Tran or TSqlTokenType.Transaction)) return null;
        var before = PrevNonTrivia(tokens, prevIdx);
        // BEGIN DISTRIBUTED TRAN |
        if (IsWord(tokens, before, "DISTRIBUTED") && PrevNonTrivia(tokens, before) is var begin && begin >= 0 && tokens[begin].TokenType == TSqlTokenType.Begin) before = begin;
        if (before < 0 || tokens[before].Offset < stmtFrom || tokens[before].TokenType is not (TSqlTokenType.Begin or TSqlTokenType.Commit
            or TSqlTokenType.Rollback or TSqlTokenType.Save))
            return null;
        for (var i = PrevNonTrivia(tokens, before); i >= 0; i = PrevNonTrivia(tokens, i))
            if (tokens[i].TokenType is TSqlTokenType.If or TSqlTokenType.Begin) return ["ELSE", "END"];
        return [];
    }

    /// <summary>
    /// A statement's own words: a permission after GRANT, DENY, REVOKE or a comma between permissions, ON or TO after one, TO (FROM
    /// for REVOKE) after the secured object; a query hint in `OPTION (`; a session option after SET and an isolation level after
    /// `TRANSACTION ISOLATION LEVEL`; a database option after `ALTER DATABASE db SET` or a comma between its options, and a recovery
    /// model after its RECOVERY; WITH GRANT OPTION after a grant's principals; and SELECT after a cursor's FOR.
    /// </summary>
    private static IReadOnlyList<string>? StatementKeywordsAt(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        bool Within(int i) => i >= 0 && tokens[i].Offset >= stmtFrom;
        var first = StatementFirst(tokens, stmtFrom);
        if (first < 0) return null;
        var head = tokens[first].TokenType;
        var prev = tokens[prevIdx];
        var type = prev.TokenType;
        var before = PrevNonTrivia(tokens, prevIdx);
        if (head is TSqlTokenType.Grant or TSqlTokenType.Deny or TSqlTokenType.Revoke)
        {
            int on = -1, to = -1;
            for (var i = first; i >= 0 && i <= prevIdx; i = NextNonTrivia(tokens, i))
            {
                if (tokens[i].TokenType == TSqlTokenType.On && on < 0) on = i;
                // The first TO is the GRANT's; a later one is another statement's (`TO app⏎BACKUP DATABASE db TO MyDevice WITH`).
                if (tokens[i].TokenType is TSqlTokenType.To or TSqlTokenType.From && to < 0) to = i;
            }
            if (to >= 0)
            {
                // Only the securable (and a column list) stands between ON and TO; another word is a later statement's
                // (`GRANT SELECT ON dbo.T⏎BACKUP DATABASE db TO MyDevice WITH |`).
                if (on >= 0 && on < to && !SecurableRun(tokens, on, to, columns: true)) return null;
                // GRANT SELECT ON dbo.T TO app WITH |, WITH GRANT |
                // Only principals stand between TO and the WITH (`TO app⏎DBCC SQLPERF(LOGSPACE) WITH` is DBCC's).
                bool PrincipalsBefore(int with)
                {
                    var at = PrevNonTrivia(tokens, with);
                    if (at <= to) return false;
                    for (; at > to; at = PrevNonTrivia(tokens, at))
                        if (!(IsQuotedOrPlainIdent(tokens[at]) || IsContextKeyword(tokens[at], "PUBLIC") || tokens[at].TokenType == TSqlTokenType.Comma)) return false;
                    return true;
                }
                if (head == TSqlTokenType.Grant && type == TSqlTokenType.With && PrincipalsBefore(prevIdx)) return ["GRANT OPTION"];
                if (head == TSqlTokenType.Grant && type == TSqlTokenType.Grant && Within(before) && tokens[before].TokenType == TSqlTokenType.With && PrincipalsBefore(before))
                    return ["OPTION"];
                return null;
            }
            if (on < 0)
            {
                // A column list's comma (`GRANT SELECT (a, |`) separates columns, not permissions.
                if (InnermostOpenParen(tokens, prevIdx + 1, stmtFrom) >= 0) return null;
                // GRANT SELECT (a, b) |: the securable's ON
                if (type == TSqlTokenType.RightParenthesis) return MatchingOpenParen(tokens, prevIdx, stmtFrom) > first ? ["ON"] : null;
                var tail = head == TSqlTokenType.Revoke ? (IReadOnlyList<string>)["ON", "FROM", "TO"] : ["ON", "TO"];
                // GRANT |, GRANT SELECT, |, REVOKE GRANT OPTION FOR |
                if (prevIdx == first || type == TSqlTokenType.Comma || (type == TSqlTokenType.For && head == TSqlTokenType.Revoke)) return TsqlCatalog.PermissionKeywords;
                var startsPermission = Within(before) && (before == first || tokens[before].TokenType is TSqlTokenType.Comma or TSqlTokenType.For);
                // GRANT CREATE |, GRANT VIEW |, GRANT ALTER |, GRANT ALTER ANY |: the permission's next word
                if (startsPermission && type == TSqlTokenType.Create) return ["TABLE", "VIEW", "PROCEDURE", "FUNCTION", "SCHEMA", "TYPE", "SYNONYM", "ROLE", "ANY DATABASE"];
                if (startsPermission && type == TSqlTokenType.View) return ["DEFINITION", "DATABASE STATE", "SERVER STATE", "CHANGE TRACKING", "ANY DATABASE", "ANY DEFINITION"];
                // GRANT VIEW ANY |, GRANT CREATE ANY |, GRANT ADMINISTER |
                if (type == TSqlTokenType.Any && Within(before) && tokens[before].TokenType == TSqlTokenType.View)
                    return ["DATABASE", "DEFINITION", "ERROR LOG", "SECURITY DEFINITION", "PERFORMANCE DEFINITION", "COLUMN MASTER KEY DEFINITION", "COLUMN ENCRYPTION KEY DEFINITION"];
                if (type == TSqlTokenType.Any && Within(before) && tokens[before].TokenType == TSqlTokenType.Create) return ["DATABASE"];
                if (startsPermission && IsWord(tokens, prevIdx, "ADMINISTER")) return ["BULK OPERATIONS", "DATABASE BULK OPERATIONS"];
                // GRANT VIEW ANY ERROR |, ADMINISTER BULK |, AUTHENTICATE |: the rest of a longer permission, and ON or TO after a whole one.
                if (PermissionRest(tokens, prevIdx, stmtFrom) is { } permissionRest) return permissionRest.Whole ? [.. permissionRest.Next, .. tail] : permissionRest.Next;
                // GRANT ALTER ANY DATABASE |, ALTER ANY EVENT |: the rest of a longer kind, and ON or TO after a whole one.
                if (AlterAnyRest(tokens, prevIdx, stmtFrom) is { } rest) return rest.Whole ? [.. rest.Next, .. tail] : rest.Next;
                if (startsPermission && type == TSqlTokenType.Alter) return ["ON", "TO", .. TsqlCatalog.AlterAnyKeywords.Select(kind => "ANY " + kind)];
                if (type == TSqlTokenType.Any && Within(before) && tokens[before].TokenType == TSqlTokenType.Alter) return TsqlCatalog.AlterAnyKeywords;
                // GRANT BACKUP |, GRANT CONNECT |, GRANT CONNECT ANY |, GRANT CONTROL |, GRANT IMPERSONATE |, IMPERSONATE ANY |
                if (startsPermission && type == TSqlTokenType.Backup) return ["DATABASE", "LOG"];
                if (startsPermission && IsWord(tokens, prevIdx, "CONNECT")) return ["SQL", "ANY DATABASE", "REPLICATION", "ON", "TO"];
                if (startsPermission && IsWord(tokens, prevIdx, "CONTROL")) return ["SERVER", "ON", "TO"];
                if (startsPermission && IsWord(tokens, prevIdx, "IMPERSONATE")) return ["ANY LOGIN", "ON", "TO"];
                if (type == TSqlTokenType.Any && IsWord(tokens, before, "CONNECT")) return ["DATABASE"];
                if (type == TSqlTokenType.Any && IsWord(tokens, before, "IMPERSONATE")) return ["LOGIN"];
                // GRANT SELECT |, GRANT CREATE TABLE |, GRANT ALTER ANY SCHEMA |, GRANT VIEW DATABASE STATE |
                if (startsPermission) return tail;
                // GRANT VIEW DATABASE |, GRANT VIEW SERVER |
                if ((IsContextKeyword(prev, "DATABASE") || IsContextKeyword(prev, "SERVER")) && Within(before) && tokens[before].TokenType == TSqlTokenType.View
                    && PrevNonTrivia(tokens, before) is var viewBefore && (viewBefore == first || (Within(viewBefore) && tokens[viewBefore].TokenType is TSqlTokenType.Comma or TSqlTokenType.For)))
                    return ["STATE"];
                var run = before;
                // GRANT ALTER ANY DATABASE DDL TRIGGER |, GRANT BACKUP DATABASE |, GRANT CONNECT ANY DATABASE |, GRANT CONTROL SERVER |
                for (var words = 1; words < 5 && Within(run); words++, run = PrevNonTrivia(tokens, run))
                {
                    var runBefore = PrevNonTrivia(tokens, run);
                    if (runBefore == first || (Within(runBefore) && tokens[runBefore].TokenType is TSqlTokenType.Comma or TSqlTokenType.For))
                        return tokens[run].TokenType is TSqlTokenType.Create or TSqlTokenType.Alter or TSqlTokenType.View or TSqlTokenType.Backup
                            || IsWord(tokens, run, "CONNECT") || IsWord(tokens, run, "CONTROL") || IsWord(tokens, run, "IMPERSONATE") || IsWord(tokens, run, "ADMINISTER") ? tail : null;
                }
                return null;
            }
            // GRANT SELECT ON |: a securable's class (a bare name too, which no keyword can be mistaken for)
            if (prevIdx == on) return ["SCHEMA::", "OBJECT::", "DATABASE::", "TYPE::"];
            // GRANT SELECT ON dbo.T |, GRANT EXECUTE ON SCHEMA::app |, GRANT SELECT ON dbo.T (a, b) |
            if (prevIdx > on && (IsQuotedOrPlainIdent(prev) || type == TSqlTokenType.Schema
                || (type == TSqlTokenType.RightParenthesis && MatchingOpenParen(tokens, prevIdx, stmtFrom) is var columns && columns > on && InnermostOpenParen(tokens, prevIdx + 1, stmtFrom) < 0)))
                return head == TSqlTokenType.Revoke ? ["FROM", "TO"] : ["TO"];
            return null;
        }
        // OPTION (|, OPTION (RECOMPILE, |
        if (type is TSqlTokenType.LeftParenthesis or TSqlTokenType.Comma)
        {
            var open = type == TSqlTokenType.LeftParenthesis ? prevIdx : InnermostOpenParen(tokens, prevIdx, stmtFrom);
            if (open >= 0 && PrevNonTrivia(tokens, open) is var option && Within(option) && tokens[option].TokenType == TSqlTokenType.Option) return TsqlCatalog.QueryHintKeywords;
        }
        if (head == TSqlTokenType.Set)
        {
            var altered = AlteredBeforeSet(tokens, first);
            // ALTER DATABASE SCOPED CONFIGURATION SET |, SET MAXDOP = |
            if (altered == TSqlTokenType.Table && IsScopedConfigurationSet(tokens, first))
                return prevIdx == first ? TsqlCatalog.ScopedConfigurationKeywords
                    : type == TSqlTokenType.EqualsSign ? ScopedConfigurationValues(tokens[before].Text.ToUpperInvariant()) : null;
            if (altered == TSqlTokenType.Table) return null;
            if (prevIdx == first) return altered == TSqlTokenType.Database ? TsqlCatalog.DatabaseOptionKeywords : TsqlCatalog.SetOptionKeywords;
            // ALTER DATABASE db SET READ_ONLY, |: the next option (not inside QUERY_STORE = ON (... , |), nor a later DBCC's or BACKUP's comma).
            if (altered == TSqlTokenType.Database)
                return type == TSqlTokenType.Comma && FollowsDatabaseSet(tokens, prevIdx) ? TsqlCatalog.DatabaseOptionKeywords : null;
            // SET ANSI_NULLS, |, SET STATISTICS IO, |: the list's next switch.
            if (type == TSqlTokenType.Comma && altered == TSqlTokenType.None)
            {
                var item = before;
                while (item >= 0 && tokens[item].Text is { Length: > 0 } word && char.IsLetter(word[0]) && PrevNonTrivia(tokens, item) is var comma && comma >= 0
                    && tokens[comma].TokenType == TSqlTokenType.Comma) item = PrevNonTrivia(tokens, comma);
                if (item >= 0 && tokens[item].Text is { Length: > 0 } itemWord && char.IsLetter(itemWord[0]))
                {
                    var listOwner = PrevNonTrivia(tokens, item);
                    if (listOwner == first) return TsqlCatalog.SetOptionKeywords;
                    if (IsWord(tokens, listOwner, "STATISTICS") && PrevNonTrivia(tokens, listOwner) == first) return ["IO", "TIME", "XML", "PROFILE"];
                }
                return null;
            }
            if (type == TSqlTokenType.Transaction && before == first) return ["ISOLATION LEVEL"];
            if (IsWord(tokens, prevIdx, "LEVEL") && IsWord(tokens, before, "ISOLATION")) return ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SNAPSHOT", "SERIALIZABLE"];
            if (IsWord(tokens, prevIdx, "READ") && IsWord(tokens, before, "LEVEL")) return ["UNCOMMITTED", "COMMITTED"];
            return null;
        }
        // ALTER DATABASE SCOPED CONFIGURATION FOR |, CLEAR |
        if (head == TSqlTokenType.Alter && type == TSqlTokenType.For && IsWord(tokens, before, "CONFIGURATION")) return ["SECONDARY"];
        if (head == TSqlTokenType.Alter && IsWord(tokens, prevIdx, "CLEAR") && (IsWord(tokens, before, "CONFIGURATION") || IsWord(tokens, before, "SECONDARY"))) return ["PROCEDURE_CACHE"];
        // CREATE EVENT NOTIFICATION n ON |, ON SERVER |, ON QUEUE q |, WITH FAN_IN |
        if (head is TSqlTokenType.Create or TSqlTokenType.Drop && first >= 0 && IsWord(tokens, NextNonTrivia(tokens, first), "EVENT")
            && IsWord(tokens, NextNonTrivia(tokens, NextNonTrivia(tokens, first)), "NOTIFICATION"))
        {
            if (type == TSqlTokenType.On && Within(before) && IsQuotedOrPlainIdent(tokens[before]))
            {
                var notified = before;
                while (PrevNonTrivia(tokens, notified) is var comma && Within(comma) && tokens[comma].TokenType == TSqlTokenType.Comma
                    && PrevNonTrivia(tokens, comma) is var earlier && Within(earlier) && IsQuotedOrPlainIdent(tokens[earlier])) notified = earlier;
                if (IsWord(tokens, PrevNonTrivia(tokens, notified), "NOTIFICATION")) return ["SERVER", "DATABASE", "QUEUE"];
            }
            if (head == TSqlTokenType.Create && IsWord(tokens, prevIdx, "SERVER") && Within(before) && tokens[before].TokenType == TSqlTokenType.On) return ["FOR", "WITH FAN_IN"];
            // ON QUEUE dbo.q |
            var queueName = prevIdx;
            while (IsQuotedOrPlainIdent(tokens[queueName]) && PrevNonTrivia(tokens, queueName) is var dot && Within(dot) && tokens[dot].TokenType == TSqlTokenType.Dot
                && PrevNonTrivia(tokens, dot) is var part && Within(part)) queueName = part;
            if (head == TSqlTokenType.Create && IsQuotedOrPlainIdent(tokens[queueName]) && IsWord(tokens, PrevNonTrivia(tokens, queueName), "QUEUE")) return ["FOR", "WITH FAN_IN"];
        }
        // ... WITH FAN_IN |: the bounds split a WITH, so FAN_IN, an event notification's alone, is enough.
        if (IsWord(tokens, prevIdx, "FAN_IN") && before >= 0 && tokens[before].TokenType == TSqlTokenType.With) return ["FOR"];
        // CREATE|UPDATE STATISTICS ... WITH |, CREATE|ALTER LOGIN ... WITH |, CREATE|ALTER USER ... WITH |, and after a comma of those options
        // ... WITH SAMPLE 10 |
        if (IsLiteral(type) && IsWord(tokens, before, "SAMPLE") && OptionsWith(tokens, prevIdx, stmtFrom) == "STATISTICS") return ["PERCENT", "ROWS"];
        if ((type is TSqlTokenType.With or TSqlTokenType.Comma || (type == TSqlTokenType.EqualsSign && Within(before))) && OptionsWith(tokens, prevIdx, stmtFrom) is { } options)
            return type == TSqlTokenType.EqualsSign
                ? IsWord(tokens, before, "CHECK_POLICY") || IsWord(tokens, before, "CHECK_EXPIRATION") || IsWord(tokens, before, "INCREMENTAL")
                    || IsWord(tokens, before, "PERSIST_SAMPLE_PERCENT") || IsWord(tokens, before, "AUTO_DROP") ? ["ON", "OFF"] : null
                : options switch
                {
                    "STATISTICS" => ["FULLSCAN", "SAMPLE", "NORECOMPUTE", "INCREMENTAL", "AUTO_DROP", "RESAMPLE"],
                    "LOGIN" => TsqlCatalog.LoginOptionKeywords,
                    // Only ALTER renames.
                    "CREATE APPLICATION ROLE" => ["PASSWORD", "DEFAULT_SCHEMA"],
                    "APPLICATION ROLE" => ["PASSWORD", "DEFAULT_SCHEMA", "NAME"],
                    _ => ["DEFAULT_SCHEMA", "NAME", "LOGIN", "PASSWORD", "DEFAULT_LANGUAGE", "ALLOW_ENCRYPTED_VALUE_MODIFICATIONS"],
                };
        // ALTER DATABASE SCOPED CONFIGURATION |, ... FOR SECONDARY |
        if (head == TSqlTokenType.Alter && IsWord(tokens, prevIdx, "CONFIGURATION") && IsWord(tokens, before, "SCOPED")) return ["SET", "CLEAR PROCEDURE_CACHE", "FOR SECONDARY"];
        if (head == TSqlTokenType.Alter && IsWord(tokens, prevIdx, "SECONDARY") && Within(before) && tokens[before].TokenType == TSqlTokenType.For
            && IsWord(tokens, PrevNonTrivia(tokens, before), "CONFIGURATION")) return ["SET", "CLEAR PROCEDURE_CACHE"];
        // CREATE TRIGGER ddl ON DATABASE |, ON ALL SERVER |, CREATE EVENT NOTIFICATION n ON DATABASE |: the events or options.
        if ((type == TSqlTokenType.Database || (IsWord(tokens, prevIdx, "SERVER") && Within(before) && tokens[before].TokenType == TSqlTokenType.All))
            && (type == TSqlTokenType.Database ? before : PrevNonTrivia(tokens, before)) is var triggerOn && Within(triggerOn) && tokens[triggerOn].TokenType == TSqlTokenType.On
            && head is TSqlTokenType.Create or TSqlTokenType.Alter && TriggerOn(tokens, triggerOn))
            return StatementFirst(tokens, stmtFrom) is var created && IsWord(tokens, NextNonTrivia(tokens, created), "EVENT") ? ["FOR", "WITH FAN_IN"] : ["FOR", "AFTER", "WITH"];
        // ALTER TABLE t ENABLE TRIGGER |: a trigger's name, or ALL.
        if (type == TSqlTokenType.Trigger && (IsWord(tokens, before, "ENABLE") || IsWord(tokens, before, "DISABLE"))) return ["ALL"];
        // DECLARE c CURSOR [options] FOR |
        if (head == TSqlTokenType.Declare && type == TSqlTokenType.For)
            for (var i = PrevNonTrivia(tokens, prevIdx); Within(i); i = PrevNonTrivia(tokens, i))
                if (tokens[i].TokenType == TSqlTokenType.Cursor) return ["SELECT", "WITH"];
        return null;
    }

    /// <summary>What follows a GRANT's or DENY's principal (WITH GRANT OPTION, AS) and a REVOKE's (CASCADE, AS) on its line.</summary>
    private static IReadOnlyList<string>? PrincipalTailAt(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom, bool wordStartsLine)
    {
        if (wordStartsLine || !IsQuotedOrPlainIdent(tokens[prevIdx])) return null;
        var first = StatementFirst(tokens, stmtFrom);
        if (first < 0 || tokens[first].TokenType is not (TSqlTokenType.Grant or TSqlTokenType.Deny or TSqlTokenType.Revoke)) return null;
        var at = PrevNonTrivia(tokens, prevIdx);
        while (at >= 0 && tokens[at].Offset >= stmtFrom && tokens[at].TokenType == TSqlTokenType.Comma && PrevNonTrivia(tokens, at) is var item && item >= 0
            && IsQuotedOrPlainIdent(tokens[item]))
            at = PrevNonTrivia(tokens, item);
        if (at < 0 || tokens[at].Offset < stmtFrom || tokens[at].TokenType is not (TSqlTokenType.To or TSqlTokenType.From)) return null;
        return tokens[first].TokenType switch
        {
            TSqlTokenType.Grant => ["WITH GRANT OPTION", "AS"],
            TSqlTokenType.Deny => ["CASCADE", "AS"],
            _ => ["CASCADE", "AS"]
        };
    }

    /// <summary>
    /// The words of statements the bounds may not split off (KILL and DBCC start none, and a WITH, SELECT or UPDATE may start one):
    /// a collation after COLLATE; an object's kind after CREATE, CREATE UNIQUE, CLUSTERED or OR ALTER; ALTER DATABASE ... SET's WITH ROLLBACK termination;
    /// KILL's WITH STATUSONLY; a DBCC command and its WITH options; TRANSACTION after BEGIN DISTRIBUTED; UPDATE or READ ONLY after a
    /// cursor query's FOR and OF after its FOR UPDATE; ALTER LOGIN's actions; what CREATE USER's FOR or FROM maps; and ALTER
    /// AUTHORIZATION's ON, a class's rest, TO and SCHEMA OWNER. Each reads back only over its own statement's words, so none fires in a later statement.
    /// </summary>
    private static IReadOnlyList<string>? CommandKeywordsAt(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom, bool wordStartsLine)
    {
        bool Within(int i) => i >= 0 && tokens[i].Offset >= stmtFrom;
        bool Is(int i, TSqlTokenType t) => i >= 0 && tokens[i].TokenType == t;
        var prev = tokens[prevIdx];
        var type = prev.TokenType;
        var before = PrevNonTrivia(tokens, prevIdx);
        var first = StatementFirst(tokens, stmtFrom);
        var head = first >= 0 ? tokens[first].TokenType : TSqlTokenType.None;
        if (type == TSqlTokenType.Collate) return TsqlCatalog.CollationKeywords;
        // CREATE |, CREATE UNIQUE |, CREATE [UNIQUE] CLUSTERED |, CREATE OR |, CREATE OR ALTER |
        if (head == TSqlTokenType.Create)
        {
            if (prevIdx == first) return TsqlCatalog.CreateKindKeywords;
            if (type == TSqlTokenType.Unique && before == first) return ["CLUSTERED", "NONCLUSTERED", "INDEX"];
            if (type is TSqlTokenType.Clustered or TSqlTokenType.NonClustered)
            {
                if (before == first) return ["INDEX", "COLUMNSTORE INDEX"];
                if (Is(before, TSqlTokenType.Unique) && PrevNonTrivia(tokens, before) == first) return ["INDEX"];
            }
            if (type == TSqlTokenType.Or && before == first) return ["ALTER"];
        }
        if (type == TSqlTokenType.Alter && Is(before, TSqlTokenType.Or) && Is(PrevNonTrivia(tokens, before), TSqlTokenType.Create))
            return ["VIEW", "PROCEDURE", "PROC", "FUNCTION", "TRIGGER"];
        // ALTER DATABASE db SET SINGLE_USER WITH |, WITH ROLLBACK |, WITH ROLLBACK AFTER 10 |: the termination. The bounds split the
        // WITH after a keyword value (`SET RECOVERY FULL WITH`), so the walk back to SET crosses them, over option words only.
        if (type == TSqlTokenType.With && FollowsDatabaseSet(tokens, prevIdx)) return ["ROLLBACK IMMEDIATE", "ROLLBACK AFTER", "NO_WAIT"];
        if (type == TSqlTokenType.Rollback && Is(before, TSqlTokenType.With) && FollowsDatabaseSet(tokens, before)) return ["IMMEDIATE", "AFTER"];
        if (!wordStartsLine && type == TSqlTokenType.Integer && IsWord(tokens, before, "AFTER") && PrevNonTrivia(tokens, before) is var rollback && Is(rollback, TSqlTokenType.Rollback)
            && PrevNonTrivia(tokens, rollback) is var with && Is(with, TSqlTokenType.With) && FollowsDatabaseSet(tokens, with))
            return ["SECONDS"];
        // KILL 53 |, KILL 53 WITH |: the statement's only option (on a new line a statement may start instead).
        if (!wordStartsLine && IsLiteral(type) && Is(before, TSqlTokenType.Kill)) return ["WITH STATUSONLY"];
        if (type == TSqlTokenType.With && before >= 0 && IsLiteral(tokens[before].TokenType) && Is(PrevNonTrivia(tokens, before), TSqlTokenType.Kill)) return ["STATUSONLY"];
        // DBCC |, DBCC CHECKDB (db) WITH |, WITH NO_INFOMSGS, |
        if (type == TSqlTokenType.Dbcc) return TsqlCatalog.DbccCommandKeywords;
        if (DbccCommandOfWith(tokens, prevIdx)) return TsqlCatalog.DbccOptionKeywords;
        // BEGIN DISTRIBUTED |
        if (IsWord(tokens, prevIdx, "DISTRIBUTED") && Is(before, TSqlTokenType.Begin)) return ["TRANSACTION", "TRAN"];
        // DECLARE c CURSOR FOR SELECT a FROM dbo.T FOR |, FOR READ |, FOR UPDATE |
        // A table source's FOR SYSTEM_TIME may stand there too, after a table's name or alias.
        if (type == TSqlTokenType.For && EndsCursorQuery(tokens, prevIdx))
            return IsQuotedOrPlainIdent(tokens[before]) ? ["UPDATE", "READ ONLY", "SYSTEM_TIME"] : ["UPDATE", "READ ONLY"];
        if (IsWord(tokens, prevIdx, "READ") && Is(before, TSqlTokenType.For) && EndsCursorQuery(tokens, before)) return ["ONLY"];
        if (!wordStartsLine && type == TSqlTokenType.Update && Is(before, TSqlTokenType.For) && EndsCursorQuery(tokens, before)) return ["OF"];
        if (head != TSqlTokenType.Alter && head != TSqlTokenType.Create) return null;
        var kind = NextNonTrivia(tokens, first);
        // ALTER LOGIN app |
        if (!wordStartsLine && head == TSqlTokenType.Alter && IsWord(tokens, kind, "LOGIN") && IsQuotedOrPlainIdent(prev) && before == kind)
            return ["ENABLE", "DISABLE", "WITH", "ADD CREDENTIAL", "DROP CREDENTIAL"];
        // CREATE USER u FOR |, CREATE USER u FROM |
        if (head == TSqlTokenType.Create && Is(kind, TSqlTokenType.User) && type is TSqlTokenType.For or TSqlTokenType.From && Within(before)
            && IsQuotedOrPlainIdent(tokens[before]) && PrevNonTrivia(tokens, before) == kind)
            return type == TSqlTokenType.For ? ["LOGIN", "CERTIFICATE", "ASYMMETRIC KEY"] : ["LOGIN", "CERTIFICATE", "ASYMMETRIC KEY", "EXTERNAL PROVIDER"];
        // ALTER AUTHORIZATION |, ON SCHEMA::|, ON ASYMMETRIC |, ON SCHEMA::s |, ON dbo.T |, TO |. (`ON |` is an object site that also lists
        // the classes, since OBJECT is the default; see AuthorizationOn.)
        if (head != TSqlTokenType.Alter || !Is(kind, TSqlTokenType.Authorization)) return null;
        if (prevIdx == kind) return ["ON"];
        int on = -1, to = -1;
        for (var i = kind; i >= 0 && i < prevIdx; i = NextNonTrivia(tokens, i))
        {
            if (tokens[i].TokenType == TSqlTokenType.On && on < 0) on = i;
            if (tokens[i].TokenType == TSqlTokenType.To && on >= 0 && to < 0) to = i;
        }
        // Only the securable stands between ON and TO (or the word); any other word is a later statement's (`ON dbo.T⏎BACKUP DATABASE db TO |`).
        if (on >= 0 && !SecurableRun(tokens, on, to >= 0 ? to : type == TSqlTokenType.To ? prevIdx : NextNonTrivia(tokens, prevIdx) is var past && past >= 0 ? past : tokens.Count))
            return null;
        // TO SCHEMA |: SCHEMA is reserved, so no principal's name.
        if (on >= 0 && to >= 0 && before == to && IsWord(tokens, prevIdx, "SCHEMA")) return ["OWNER"];
        if (on < 0 || to >= 0) return null;
        // A principal or SCHEMA OWNER (a name too: NameFollowers keeps a typed name on Enter).
        if (type == TSqlTokenType.To) return ["SCHEMA OWNER"];
        if (type == TSqlTokenType.DoubleColon) return [];
        // ON XML SCHEMA |, ON REMOTE SERVICE |: the rest of a class of three or more words; ON ASYMMETRIC KEY |, a whole class, takes only `::`.
        var classWords = new List<string>();
        var reachedOn = false;
        for (var i = prevIdx; i > on && classWords.Count < 4; i = PrevNonTrivia(tokens, i))
        {
            if (!(tokens[i].Text is { Length: > 0 } word && char.IsLetter(word[0]))) break;
            classWords.Insert(0, tokens[i].Text.ToUpperInvariant());
            if (PrevNonTrivia(tokens, i) == on) { reachedOn = true; break; }
        }
        if (!reachedOn) classWords.Clear();
        // A bare name (`ON Role |`) may be an object's, so a single word class needs a reserved word (`ON SCHEMA |`).
        if (classWords.Count > 0 && !wordStartsLine && TsqlCatalog.AuthorizationClassKeywords.Contains(string.Join(' ', classWords) + "::")
            && (classWords.Count > 1 || !IsQuotedOrPlainIdent(prev)))
            return [];
        if (classWords.Count > 1 && !wordStartsLine)
        {
            var phrase = string.Join(' ', classWords) + " ";
            List<string> classRests = [.. TsqlCatalog.AuthorizationClassKeywords.Where(c => c.StartsWith(phrase, StringComparison.Ordinal)).Select(c => c[phrase.Length..])];
            if (classRests.Count > 0) return classRests;
        }
        // The entity: `class::name` or a bare (OBJECT) name, dotted; a class's first word asks for its rest.
        var start = prevIdx;
        while (IsQuotedOrPlainIdent(tokens[start]) && PrevNonTrivia(tokens, start) is var dot && Is(dot, TSqlTokenType.Dot) && PrevNonTrivia(tokens, dot) is var part && part > on)
        {
            // `db..T` leaves the schema out.
            if (Is(part, TSqlTokenType.Dot)) part = PrevNonTrivia(tokens, part);
            if (part <= on || !IsQuotedOrPlainIdent(tokens[part])) break;
            start = part;
        }
        if (wordStartsLine || !IsQuotedOrPlainIdent(tokens[start])) return null;
        var owner = PrevNonTrivia(tokens, start);
        if (Is(owner, TSqlTokenType.DoubleColon)) return ["TO"];
        if (owner != on) return null;
        if (start == prevIdx)
        {
            var classWord = prev.Text.ToUpperInvariant() + " ";
            List<string> rests = [.. TsqlCatalog.AuthorizationClassKeywords.Where(c => c.StartsWith(classWord, StringComparison.Ordinal)).Select(c => c[classWord.Length..])];
            if (rests.Count > 0) return [.. rests, "TO"];
        }
        return ["TO"];
    }

    /// <summary>`ALTER AUTHORIZATION ON ... TO |`: a principal or SCHEMA OWNER.</summary>
    private static bool AuthorizationToAt(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        if (prevIdx < 0 || tokens[prevIdx].TokenType != TSqlTokenType.To) return false;
        var first = StatementFirst(tokens, stmtFrom);
        var kind = first >= 0 ? NextNonTrivia(tokens, first) : -1;
        if (first < 0 || tokens[first].TokenType != TSqlTokenType.Alter || kind < 0 || tokens[kind].TokenType != TSqlTokenType.Authorization) return false;
        var on = NextNonTrivia(tokens, kind);
        return on >= 0 && tokens[on].TokenType == TSqlTokenType.On && SecurableRun(tokens, on, prevIdx);
    }

    private static readonly HashSet<string> SecurableClassWords = new(
        [.. TsqlCatalog.AuthorizationClassKeywords.SelectMany(c => c.TrimEnd(':').Split(' ')), "LOGIN", "USER", "APPLICATION"], StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// The tokens after ALTER AUTHORIZATION's ON and before <paramref name="end"/> name one securable: class words, `::`, and dotted
    /// names. A name that is another statement's word counts only beside a dot or `::` (`dbo.Send`); any other word ends the statement.
    /// </summary>
    private static bool SecurableRun(IList<TSqlParserToken> tokens, int on, int end, bool columns = false)
    {
        var count = 0;
        for (var i = NextNonTrivia(tokens, on); i >= 0 && i < end; i = NextNonTrivia(tokens, i))
        {
            if (++count > 64) return false;
            var t = tokens[i].TokenType;
            if (t is TSqlTokenType.Dot or TSqlTokenType.DoubleColon) continue;
            // GRANT SELECT ON dbo.T (a, b) TO: a column list.
            if (columns && t is TSqlTokenType.LeftParenthesis or TSqlTokenType.RightParenthesis or TSqlTokenType.Comma) continue;
            if (IsQuotedOrPlainIdent(tokens[i]))
            {
                if (!StatementWordNames.Contains(tokens[i].Text)) continue;
                var (before, after) = (PrevNonTrivia(tokens, i), NextNonTrivia(tokens, i));
                if (before >= 0 && tokens[before].TokenType is TSqlTokenType.Dot or TSqlTokenType.DoubleColon) continue;
                if (after >= 0 && after < end && tokens[after].TokenType == TSqlTokenType.Dot) continue;
                // The securable's whole name (`ON Send TO`).
                if (before == on && (after < 0 || after >= end)) continue;
                return false;
            }
            if (!SecurableClassWords.Contains(tokens[i].Text)) return false;
        }
        return true;
    }

    /// <summary>`ALTER AUTHORIZATION ON |`: the ON a securable follows, a bare name being an OBJECT's.</summary>
    private static bool AuthorizationOn(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        if (prevIdx < 0 || tokens[prevIdx].TokenType != TSqlTokenType.On) return false;
        var first = StatementFirst(tokens, stmtFrom);
        var kind = first >= 0 ? NextNonTrivia(tokens, first) : -1;
        return first >= 0 && tokens[first].TokenType == TSqlTokenType.Alter && kind >= 0 && tokens[kind].TokenType == TSqlTokenType.Authorization
            && PrevNonTrivia(tokens, prevIdx) == kind;
    }

    /// <summary>Statement words that do not split the statement bounds, which a walk back over options or names must not cross.</summary>
    private static readonly HashSet<string> StatementWordNames = new(StringComparer.OrdinalIgnoreCase)
        { "THROW", "RECEIVE", "SEND", "REVERT", "GO", "RECONFIGURE", "SHUTDOWN", "CHECKPOINT", "SAVE", "WAITFOR", "MOVE", "GET" };

    /// <summary>
    /// The token at <paramref name="idx"/> follows `ALTER DATABASE db SET` across option words only: names, literals, `=`, commas, ON,
    /// OFF, FULL, DEFAULT and closed parentheses. Any other word (DBCC, BACKUP, THROW, a SELECT) belongs to another statement and stops the walk.
    /// </summary>
    private static bool FollowsDatabaseSet(IList<TSqlParserToken> tokens, int idx)
    {
        for (var (i, steps) = (PrevNonTrivia(tokens, idx), 0); i >= 0 && steps < 256; i = PrevNonTrivia(tokens, i), steps++)
        {
            var t = tokens[i].TokenType;
            if (t == TSqlTokenType.Set) return AlteredBeforeSet(tokens, i) == TSqlTokenType.Database;
            if (t == TSqlTokenType.RightParenthesis)
            {
                i = MatchingOpenParen(tokens, i, 0);
                if (i < 0) return false;
                continue;
            }
            if (!(IsQuotedOrPlainIdent(tokens[i]) || IsLiteral(t) || t is TSqlTokenType.Comma or TSqlTokenType.EqualsSign or TSqlTokenType.On or TSqlTokenType.Full
                or TSqlTokenType.Default || IsContextKeyword(tokens[i], "OFF"))) return false;
            // Another statement's opening word that reads as a name (`THROW 50000, |`, `RECEIVE conversation_handle, |`).
            if (StatementWordNames.Contains(tokens[i].Text)) return false;
        }
        return false;
    }

    /// <summary>The longer permissions, other than ALTER ANY's, that PermissionRest completes a word at a time.</summary>
    private static readonly IReadOnlyList<string> LongPermissions =
        ["VIEW ANY ERROR LOG", "VIEW ANY SECURITY DEFINITION", "VIEW ANY PERFORMANCE DEFINITION", "VIEW ANY COLUMN MASTER KEY DEFINITION",
         "VIEW ANY COLUMN ENCRYPTION KEY DEFINITION", "ADMINISTER BULK OPERATIONS", "ADMINISTER DATABASE BULK OPERATIONS", "AUTHENTICATE", "AUTHENTICATE SERVER"];

    /// <summary>
    /// After some words of a permission (`GRANT VIEW ANY ERROR |`): the rest of each longer permission they start, and whether they already
    /// name one; null when none starts so. A permission starts after GRANT, DENY or REVOKE, a comma or REVOKE's GRANT OPTION FOR.
    /// </summary>
    private static (IReadOnlyList<string> Next, bool Whole)? PermissionRest(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        var words = new List<string>();
        var at = prevIdx;
        for (; at >= 0 && tokens[at].Offset >= stmtFrom && words.Count < 8; at = PrevNonTrivia(tokens, at))
        {
            if (tokens[at].TokenType is TSqlTokenType.Grant or TSqlTokenType.Deny or TSqlTokenType.Revoke or TSqlTokenType.Comma or TSqlTokenType.For) break;
            if (!(tokens[at].Text is { Length: > 0 } text && char.IsLetter(text[0]))) return null;
            words.Insert(0, tokens[at].Text.ToUpperInvariant());
        }
        if (words.Count == 0 || at < 0 || tokens[at].Offset < stmtFrom || !(tokens[at].TokenType is TSqlTokenType.Grant or TSqlTokenType.Deny or TSqlTokenType.Revoke
            or TSqlTokenType.Comma or TSqlTokenType.For)) return null;
        var phrase = string.Join(' ', words);
        List<string> next = [.. LongPermissions.Where(k => k.StartsWith(phrase + " ", StringComparison.Ordinal)).Select(k => k[(phrase.Length + 1)..])];
        // A whole permission with nothing longer (`GRANT AUTHENTICATE SERVER |`) takes only ON or TO.
        return next.Count == 0 && !LongPermissions.Contains(phrase) ? null : (next, LongPermissions.Contains(phrase));
    }

    /// <summary>
    /// After `GRANT ALTER ANY` and some words of a kind: the next words of each kind those words start, and whether they already name
    /// one (`ALTER ANY DATABASE |` takes DDL TRIGGER, AUDIT, EVENT NOTIFICATION, or ON and TO); null when no kind starts so.
    /// </summary>
    private static (IReadOnlyList<string> Next, bool Whole)? AlterAnyRest(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        var words = new List<string>();
        var at = prevIdx;
        for (; at >= 0 && tokens[at].Offset >= stmtFrom && words.Count < 4 && tokens[at].TokenType != TSqlTokenType.Any; at = PrevNonTrivia(tokens, at))
        {
            if (!(tokens[at].Text is { Length: > 0 } text && char.IsLetter(text[0]))) return null;
            words.Insert(0, tokens[at].Text.ToUpperInvariant());
        }
        if (words.Count == 0 || at < 0 || tokens[at].TokenType != TSqlTokenType.Any || PrevNonTrivia(tokens, at) is var alter && (alter < 0 || tokens[alter].TokenType != TSqlTokenType.Alter))
            return null;
        var phrase = string.Join(' ', words);
        List<string> next = [.. TsqlCatalog.AlterAnyKeywords.Where(k => k.StartsWith(phrase + " ", StringComparison.Ordinal)).Select(k => k[(phrase.Length + 1)..])];
        return next.Count == 0 ? null : (next, TsqlCatalog.AlterAnyKeywords.Contains(phrase));
    }

    /// <summary><paramref name="prevIdx"/> is a DBCC command's WITH (`DBCC CHECKDB (db) WITH`) or a comma between its options.</summary>
    private static bool DbccCommandOfWith(IList<TSqlParserToken> tokens, int prevIdx)
    {
        var with = prevIdx;
        for (var steps = 0; with >= 0 && tokens[with].TokenType != TSqlTokenType.With; with = PrevNonTrivia(tokens, with), steps++)
        {
            var t = tokens[with].TokenType;
            if (steps > 64 || !(IsQuotedOrPlainIdent(tokens[with]) || IsLiteral(t) || t is TSqlTokenType.Comma or TSqlTokenType.EqualsSign)
                || StatementWordNames.Contains(tokens[with].Text)) return false;
        }
        if (with < 0 || (with != prevIdx && tokens[prevIdx].TokenType != TSqlTokenType.Comma)) return false;
        var command = PrevNonTrivia(tokens, with);
        if (command >= 0 && tokens[command].TokenType == TSqlTokenType.RightParenthesis)
        {
            var open = MatchingOpenParen(tokens, command, 0);
            command = open < 0 ? -1 : PrevNonTrivia(tokens, open);
        }
        return command >= 0 && IsQuotedOrPlainIdent(tokens[command]) && PrevNonTrivia(tokens, command) is var dbcc && dbcc >= 0 && tokens[dbcc].TokenType == TSqlTokenType.Dbcc;
    }

    /// <summary>
    /// The FOR at <paramref name="forIdx"/> follows a cursor's query at its own level (`DECLARE c CURSOR FOR SELECT a FROM dbo.T FOR`),
    /// never a later statement's: the walk back stops at a semicolon, an open parenthesis or another statement's first word.
    /// </summary>
    private static bool EndsCursorQuery(IList<TSqlParserToken> tokens, int forIdx)
    {
        var depth = 0;
        for (var (i, steps) = (PrevNonTrivia(tokens, forIdx), 0); i >= 0 && steps < 4096; i = PrevNonTrivia(tokens, i), steps++)
        {
            var t = tokens[i].TokenType;
            if (t == TSqlTokenType.RightParenthesis) { depth++; continue; }
            if (t == TSqlTokenType.LeftParenthesis) { if (depth-- == 0) return false; continue; }
            if (depth > 0) continue;
            // A table source's FOR SYSTEM_TIME belongs to the query.
            if (t == TSqlTokenType.For && IsWord(tokens, NextNonTrivia(tokens, i), "SYSTEM_TIME")) continue;
            if (t is TSqlTokenType.Semicolon or TSqlTokenType.For) return false;
            if (t == TSqlTokenType.Select)
            {
                var owner = PrevNonTrivia(tokens, i);
                if (owner >= 0 && tokens[owner].TokenType is TSqlTokenType.Union or TSqlTokenType.All or TSqlTokenType.Except or TSqlTokenType.Intersect) continue;
                if (owner < 0 || tokens[owner].TokenType != TSqlTokenType.For) return false;
                // DECLARE c [INSENSITIVE] [SCROLL] CURSOR [options] FOR SELECT
                for (var (at, words) = (PrevNonTrivia(tokens, owner), 0); at >= 0 && words < 12; at = PrevNonTrivia(tokens, at), words++)
                {
                    if (tokens[at].TokenType == TSqlTokenType.Cursor) return true;
                    if (tokens[at].TokenType == TSqlTokenType.Semicolon || StatementStarters.Contains(tokens[at].TokenType)) return false;
                }
                return false;
            }
            if (StatementStarters.Contains(t) && t != TSqlTokenType.With) return false;
        }
        return false;
    }

    /// <summary>A session option's values after `SET option` (`SET NOCOUNT |` takes ON or OFF); null for a variable or IDENTITY_INSERT's table.</summary>
    private static IReadOnlyList<string>? SetOptionValuesAt(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom, bool wordStartsLine)
    {
        if (wordStartsLine) return null;
        var first = StatementFirst(tokens, stmtFrom);
        // The option is a bare word, a keyword token for some (STATISTICS, TRANSACTION is handled elsewhere); never a variable.
        var option = tokens[prevIdx].Text;
        if (first < 0 || tokens[first].TokenType != TSqlTokenType.Set || string.IsNullOrEmpty(option) || !(char.IsLetter(option[0]) || option[0] == '_')
            || tokens[prevIdx].TokenType == TSqlTokenType.Transaction) return null;
        var before = PrevNonTrivia(tokens, prevIdx);
        var altered = AlteredBeforeSet(tokens, first);
        if (altered == TSqlTokenType.Table) return null;
        // ALTER DATABASE db SET RECOVERY |, SET READ_ONLY, RECOVERY |
        if (altered == TSqlTokenType.Database)
            return !(before == first || (before >= 0 && tokens[before].TokenType == TSqlTokenType.Comma && FollowsDatabaseSet(tokens, before))) ? null : tokens[prevIdx].Text.ToUpperInvariant() switch
            {
                "RECOVERY" => ["SIMPLE", "FULL", "BULK_LOGGED"],
                "TRUSTWORTHY" or "ANSI_NULLS" or "QUOTED_IDENTIFIER" or "AUTO_CLOSE" or "AUTO_SHRINK" or "AUTO_CREATE_STATISTICS" or "AUTO_UPDATE_STATISTICS"
                    or "AUTO_UPDATE_STATISTICS_ASYNC" or "ALLOW_SNAPSHOT_ISOLATION" or "READ_COMMITTED_SNAPSHOT" or "DB_CHAINING" or "ENCRYPTION"
                    or "ACCELERATED_DATABASE_RECOVERY" or "ANSI_PADDING" or "ANSI_WARNINGS" or "ARITHABORT" or "CONCAT_NULL_YIELDS_NULL" => ["ON", "OFF"],
                _ => null
            };
        // SET ANSI_NULLS, QUOTED_IDENTIFIER |, SET STATISTICS IO, TIME |: a list of switches.
        if (before >= 0 && tokens[before].TokenType == TSqlTokenType.Comma)
        {
            bool IsOption(int i) => i >= 0 && tokens[i].Text is { Length: > 0 } word && (char.IsLetter(word[0]) || word[0] == '_');
            var item = PrevNonTrivia(tokens, before);
            while (IsOption(item) && PrevNonTrivia(tokens, item) is var comma && comma >= 0 && tokens[comma].TokenType == TSqlTokenType.Comma) item = PrevNonTrivia(tokens, comma);
            if (!IsOption(item)) return null;
            var listOwner = PrevNonTrivia(tokens, item);
            return listOwner == first || (IsWord(tokens, listOwner, "STATISTICS") && PrevNonTrivia(tokens, listOwner) == first) ? ["ON", "OFF"] : null;
        }
        if (before == first)
            return tokens[prevIdx].Text.ToUpperInvariant() switch
            {
                "IDENTITY_INSERT" => null,
                "DEADLOCK_PRIORITY" => ["LOW", "NORMAL", "HIGH"],
                "STATISTICS" => ["IO", "TIME", "XML", "PROFILE"],
                "DATEFIRST" or "LOCK_TIMEOUT" or "ROWCOUNT" or "TEXTSIZE" or "QUERY_GOVERNOR_COST_LIMIT" or "LANGUAGE" or "DATEFORMAT" or "CONTEXT_INFO" => [],
                _ => ["ON", "OFF"]
            };
        return IsWord(tokens, before, "STATISTICS") && PrevNonTrivia(tokens, before) == first ? ["ON", "OFF"] : null;
    }

    /// <summary>A window frame's keywords in `OVER (... ROWS | RANGE ...)`: BETWEEN, UNBOUNDED, CURRENT ROW, PRECEDING, FOLLOWING.</summary>
    private static IReadOnlyList<string>? WindowFrameKeywordsAt(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        // The frame's unit at this parenthesis level, and the OVER that owns the parenthesis.
        int unit = -1, depth = 0, open = -1;
        for (var i = prevIdx; i >= 0 && tokens[i].Offset >= stmtFrom; i = PrevNonTrivia(tokens, i))
        {
            var type = tokens[i].TokenType;
            if (type == TSqlTokenType.RightParenthesis) depth++;
            else if (type == TSqlTokenType.LeftParenthesis) { if (depth-- == 0) { open = i; break; } }
            else if (depth == 0 && unit < 0 && (IsContextKeyword(tokens[i], "ROWS") || IsContextKeyword(tokens[i], "RANGE")) && EndsFrameItem(tokens, i, stmtFrom)) unit = i;
        }
        if (unit < 0 || !OwnsWindow(tokens, open)) return null;
        var prev = tokens[prevIdx];
        if (prevIdx == unit) return ["BETWEEN", "UNBOUNDED PRECEDING", "CURRENT ROW"];
        if (prev.TokenType == TSqlTokenType.Between) return ["UNBOUNDED PRECEDING", "CURRENT ROW"];
        if (prev.TokenType == TSqlTokenType.And) return ["UNBOUNDED FOLLOWING", "CURRENT ROW"];
        if (IsWord(tokens, prevIdx, "UNBOUNDED") || prev.TokenType is TSqlTokenType.Integer or TSqlTokenType.Variable) return ["PRECEDING", "FOLLOWING"];
        if (IsWord(tokens, prevIdx, "CURRENT")) return ["ROW"];
        return null;
    }

    /// <summary>The `(` at <paramref name="open"/> holds a window: `OVER (`, or a WINDOW clause's `w AS (`.</summary>
    private static bool OwnsWindow(IList<TSqlParserToken> tokens, int open)
    {
        if (open < 0) return false;
        var owner = PrevNonTrivia(tokens, open);
        if (owner < 0) return false;
        if (tokens[owner].TokenType == TSqlTokenType.Over) return true;
        if (tokens[owner].TokenType != TSqlTokenType.As || PrevNonTrivia(tokens, owner) is var name && (name < 0 || !IsQuotedOrPlainIdent(tokens[name]))) return false;
        // `WINDOW a AS (...), b AS (`: step back over the earlier definitions to WINDOW; a CTE list's comma leads to WITH instead.
        var clause = PrevNonTrivia(tokens, name);
        while (clause >= 0 && tokens[clause].TokenType == TSqlTokenType.Comma)
        {
            var close = PrevNonTrivia(tokens, clause);
            if (close < 0 || tokens[close].TokenType != TSqlTokenType.RightParenthesis) return false;
            var earlierOpen = MatchingOpenParen(tokens, close, 0);
            var asIdx = earlierOpen < 0 ? -1 : PrevNonTrivia(tokens, earlierOpen);
            if (asIdx < 0 || tokens[asIdx].TokenType != TSqlTokenType.As) return false;
            clause = PrevNonTrivia(tokens, PrevNonTrivia(tokens, asIdx));
        }
        return clause >= 0 && IsContextKeyword(tokens[clause], "WINDOW");
    }

    /// <summary>ROWS or RANGE may follow a finished ORDER BY item in a window that has no frame yet: `OVER (ORDER BY b |`.</summary>
    private static bool FrameMayOpen(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        var open = InnermostOpenParen(tokens, prevIdx + 1, stmtFrom);
        if (!OwnsWindow(tokens, open)) return false;
        for (var i = PrevNonTrivia(tokens, prevIdx); i > open; i = PrevNonTrivia(tokens, i))
            if (IsContextKeyword(tokens[i], "ROWS") || IsContextKeyword(tokens[i], "RANGE")) return false;
        // A sort item's end, as ROWS's own check reads it: the next token would stand where the unit does.
        var probe = prevIdx;
        var type = tokens[probe].TokenType;
        if (!(IsQuotedOrPlainIdent(tokens[probe]) || IsLiteral(type) || type is TSqlTokenType.Asc or TSqlTokenType.Desc or TSqlTokenType.RightParenthesis
            or TSqlTokenType.Variable or TSqlTokenType.End or TSqlTokenType.Null))
            return false;
        for (var i = probe; i > open; i = PrevNonTrivia(tokens, i))
        {
            if (tokens[i].TokenType == TSqlTokenType.RightParenthesis) { i = MatchingOpenParen(tokens, i, stmtFrom); if (i < 0) return false; continue; }
            if (tokens[i].TokenType == TSqlTokenType.Order) return true;
            if (IsContextKeyword(tokens[i], "PARTITION")) return false;
        }
        return false;
    }

    /// <summary>
    /// The ROWS or RANGE at <paramref name="unitIdx"/> follows a finished ORDER BY item, so it opens a frame; a column named rows
    /// (`ORDER BY p.rows`, `PARTITION BY range`) follows a dot, BY, a comma, `(` or an operator.
    /// </summary>
    private static bool EndsFrameItem(IList<TSqlParserToken> tokens, int unitIdx, int stmtFrom)
    {
        var item = PrevNonTrivia(tokens, unitIdx);
        if (item < 0 || tokens[item].Offset < stmtFrom) return false;
        var type = tokens[item].TokenType;
        if (!(IsQuotedOrPlainIdent(tokens[item]) || IsLiteral(type) || type is TSqlTokenType.Asc or TSqlTokenType.Desc or TSqlTokenType.RightParenthesis
            or TSqlTokenType.Variable or TSqlTokenType.End or TSqlTokenType.Null))
            return false;
        // The item belongs to an ORDER BY at this level.
        var depth = 0;
        for (var i = item; i >= 0 && tokens[i].Offset >= stmtFrom; i = PrevNonTrivia(tokens, i))
        {
            var t = tokens[i].TokenType;
            if (t == TSqlTokenType.RightParenthesis) depth++;
            else if (t == TSqlTokenType.LeftParenthesis) { if (depth-- == 0) return false; }
            else if (depth == 0 && t == TSqlTokenType.Order) return true;
            else if (depth == 0 && IsContextKeyword(tokens[i], "PARTITION")) return false;
        }
        return false;
    }

    /// <summary>A DML trigger's events after FOR, AFTER, INSTEAD OF or a comma between them; none for a DDL trigger; null elsewhere.</summary>
    private static IReadOnlyList<string>? TriggerEventsAt(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        var prev = tokens[prevIdx];
        var before = PrevNonTrivia(tokens, prevIdx);
        var opens = prev.TokenType == TSqlTokenType.For || IsContextKeyword(prev, "AFTER")
            || (prev.TokenType == TSqlTokenType.Of && before >= 0 && IsContextKeyword(tokens[before], "INSTEAD"))
            || (prev.TokenType == TSqlTokenType.Comma && before >= 0 && tokens[before].TokenType is TSqlTokenType.Insert or TSqlTokenType.Update or TSqlTokenType.Delete);
        if (!opens) return null;
        var first = StatementFirst(tokens, stmtFrom);
        if (first < 0 || tokens[first].TokenType is not (TSqlTokenType.Create or TSqlTokenType.Alter)) return null;
        if (!ModuleHeaderBefore(tokens, first, prevIdx + 1, out var trigger) || !trigger) return null;
        for (var i = first; i >= 0 && i < prevIdx; i = NextNonTrivia(tokens, i))
            if (tokens[i].TokenType == TSqlTokenType.On && NextNonTrivia(tokens, i) is var target && target >= 0
                && tokens[target].TokenType is TSqlTokenType.Database or TSqlTokenType.All)
                return [];
        return TsqlCatalog.TriggerEventKeywords;
    }

    /// <summary>
    /// Whose row count <paramref name="idx"/> ends: "OFFSET" (`OFFSET (@p - 1) * @s |`) or "FETCH" (`FETCH NEXT @n * 2 |`); null
    /// elsewhere. The count is an arithmetic expression of literals, variables, calls and parentheses.
    /// </summary>
    private static string? RowCountOwner(IList<TSqlParserToken> tokens, int idx, int stmtFrom)
    {
        if (idx < 0 || tokens[idx].Offset < stmtFrom) return null;
        var lastType = tokens[idx].TokenType;
        if (!(IsLiteral(lastType) || lastType is TSqlTokenType.Variable or TSqlTokenType.RightParenthesis)) return null;
        var at = idx;
        while (at >= 0 && tokens[at].Offset >= stmtFrom)
        {
            var type = tokens[at].TokenType;
            // OFFSET (, NEXT ( and FIRST ( open the count, not a call.
            if (IsContextKeyword(tokens[at], "OFFSET") || IsContextKeyword(tokens[at], "NEXT") || IsContextKeyword(tokens[at], "FIRST")) break;
            if (type == TSqlTokenType.RightParenthesis) { at = MatchingOpenParen(tokens, at, stmtFrom); if (at < 0) return null; }
            else if (!(IsLiteral(type) || type is TSqlTokenType.Variable or TSqlTokenType.Plus or TSqlTokenType.Minus or TSqlTokenType.Star
                or TSqlTokenType.Divide or TSqlTokenType.PercentSign or TSqlTokenType.Dot || (IsQuotedOrPlainIdent(tokens[at]) && NextNonTrivia(tokens, at) is var call && call >= 0
                    && tokens[call].TokenType is TSqlTokenType.LeftParenthesis or TSqlTokenType.Dot))) break;
            at = PrevNonTrivia(tokens, at);
        }
        if (at < 0 || tokens[at].Offset < stmtFrom) return null;
        // A column named offset (`SELECT id, offset + 1`, `t.offset`) is no clause: OFFSET follows an ORDER BY item.
        if (IsContextKeyword(tokens[at], "OFFSET"))
            return PrevNonTrivia(tokens, at) is var item && item >= 0 && tokens[item].Offset >= stmtFrom && (IsQuotedOrPlainIdent(tokens[item]) || IsLiteral(tokens[item].TokenType)
                || tokens[item].TokenType is TSqlTokenType.Asc or TSqlTokenType.Desc or TSqlTokenType.RightParenthesis or TSqlTokenType.Variable) ? "OFFSET" : null;
        if (!IsContextKeyword(tokens[at], "NEXT") && !IsContextKeyword(tokens[at], "FIRST")) return null;
        var fetch = PrevNonTrivia(tokens, at);
        return fetch >= 0 && tokens[fetch].TokenType == TSqlTokenType.Fetch ? "FETCH" : null;
    }

    /// <summary>`fromIdx` is the FROM of a cursor's `FETCH [NEXT | PRIOR | FIRST | LAST | ABSOLUTE n | RELATIVE n] FROM [GLOBAL]`.</summary>
    private static bool FollowsCursorFetch(IList<TSqlParserToken> tokens, int fromIdx, int stmtFrom)
    {
        if (fromIdx >= 0 && IsContextKeyword(tokens[fromIdx], "GLOBAL")) fromIdx = PrevNonTrivia(tokens, fromIdx);
        if (fromIdx < 0 || tokens[fromIdx].Offset < stmtFrom || tokens[fromIdx].TokenType != TSqlTokenType.From) return false;
        var at = PrevNonTrivia(tokens, fromIdx);
        for (var steps = 0; at >= 0 && tokens[at].Offset >= stmtFrom && steps < 4; steps++, at = PrevNonTrivia(tokens, at))
            if (tokens[at].TokenType == TSqlTokenType.Fetch) return true;
        return false;
    }

    /// <summary>
    /// An INSERT's sources after its target, hint, column list or OUTPUT clause: `INSERT INTO dbo.T |`, `INSERT dbo.T (a, b) |`,
    /// `INSERT INTO @t OUTPUT inserted.a |`; a MERGE's `THEN INSERT (a) |` takes only VALUES or DEFAULT VALUES.
    /// </summary>
    private static IReadOnlyList<string>? InsertSourcesAt(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        bool Within(int i) => i >= 0 && tokens[i].Offset >= stmtFrom;
        var at = prevIdx;
        var outputWantsInto = false;
        // Step back over an OUTPUT clause (`OUTPUT inserted.a [INTO @t (a)] |`) to the target before it; one with no INTO yet may take it.
        if (Within(at) && (IsQuotedOrPlainIdent(tokens[at]) || tokens[at].TokenType is TSqlTokenType.RightParenthesis or TSqlTokenType.Star or TSqlTokenType.Variable))
        {
            var depth = 0;
            var sawInto = false;
            for (var i = at; Within(i); i = PrevNonTrivia(tokens, i))
            {
                var type = tokens[i].TokenType;
                if (type == TSqlTokenType.RightParenthesis) depth++;
                else if (type == TSqlTokenType.LeftParenthesis) { if (depth-- == 0) break; }
                else if (depth > 0) continue;
                else if (IsContextKeyword(tokens[i], "OUTPUT")) { outputWantsInto = !sawInto; at = PrevNonTrivia(tokens, i); break; }
                else if (type == TSqlTokenType.Into) sawInto = true;
                else if (type is TSqlTokenType.Insert or TSqlTokenType.Values or TSqlTokenType.Select or TSqlTokenType.Semicolon) break;
            }
        }
        // Step back over the column list and a table hint: `(a, b)`, `WITH (TABLOCK)`, `WITH (TABLOCK) (a)`.
        for (var groups = 0; groups < 2 && Within(at) && tokens[at].TokenType == TSqlTokenType.RightParenthesis; groups++)
        {
            at = MatchingOpenParen(tokens, at, stmtFrom);
            at = at < 0 ? -1 : PrevNonTrivia(tokens, at);
            if (Within(at) && tokens[at].TokenType == TSqlTokenType.With) at = PrevNonTrivia(tokens, at);
        }
        // A MERGE's `THEN INSERT (a) |`.
        if (Within(at) && tokens[at].TokenType == TSqlTokenType.Insert)
            return Within(PrevNonTrivia(tokens, at)) && tokens[PrevNonTrivia(tokens, at)].TokenType == TSqlTokenType.Then ? TsqlCatalog.MergeInsertSourceKeywords : null;
        var name = at;
        while (Within(at) && (IsQuotedOrPlainIdent(tokens[at]) || tokens[at].TokenType is TSqlTokenType.Dot or TSqlTokenType.Variable))
            at = PrevNonTrivia(tokens, at);
        if (at == name || !Within(at)) return null;
        if (tokens[at].TokenType == TSqlTokenType.Into) at = PrevNonTrivia(tokens, at);
        if (IsWord(tokens, at, "PERCENT")) at = PrevNonTrivia(tokens, at);
        // INSERT TOP (5) INTO
        if (Within(at) && tokens[at].TokenType == TSqlTokenType.RightParenthesis && MatchingOpenParen(tokens, at, stmtFrom) is var topOpen && topOpen >= 0
            && PrevNonTrivia(tokens, topOpen) is var top && Within(top) && tokens[top].TokenType == TSqlTokenType.Top)
            at = PrevNonTrivia(tokens, top);
        if (!Within(at) || tokens[at].TokenType != TSqlTokenType.Insert) return null;
        // BULK INSERT dbo.T FROM: no INSERT's source. The statement's bounds start at INSERT, so BULK lies just before them.
        var bulk = PrevNonTrivia(tokens, at);
        if (bulk >= 0 && tokens[bulk].TokenType == TSqlTokenType.Bulk) return null;
        return outputWantsInto ? TsqlCatalog.OutputInsertSourceKeywords : TsqlCatalog.InsertSourceKeywords;
    }

    /// <summary>`onIdx` is a foreign key's ON: after `REFERENCES t [(a)]` or after an earlier action (`ON DELETE CASCADE ON`).</summary>
    private static bool FollowsReferences(IList<TSqlParserToken> tokens, int onIdx, int stmtFrom)
    {
        var at = PrevNonTrivia(tokens, onIdx);
        if (at < 0 || tokens[at].Offset < stmtFrom) return false;
        var type = tokens[at].TokenType;
        // An earlier action: CASCADE, NO ACTION, SET NULL, SET DEFAULT.
        if (type == TSqlTokenType.Cascade || IsContextKeyword(tokens[at], "ACTION")) return true;
        if (type is TSqlTokenType.Null or TSqlTokenType.Default)
        {
            var set = PrevNonTrivia(tokens, at);
            return set >= 0 && tokens[set].TokenType == TSqlTokenType.Set && PrevNonTrivia(tokens, set) is var event_ && event_ >= 0
                && tokens[event_].TokenType is TSqlTokenType.Delete or TSqlTokenType.Update;
        }
        if (type == TSqlTokenType.RightParenthesis) { at = MatchingOpenParen(tokens, at, stmtFrom); at = at < 0 ? -1 : PrevNonTrivia(tokens, at); }
        var name = at;
        while (at >= 0 && tokens[at].Offset >= stmtFrom && (IsQuotedOrPlainIdent(tokens[at]) || tokens[at].TokenType == TSqlTokenType.Dot)) at = PrevNonTrivia(tokens, at);
        return at != name && at >= 0 && tokens[at].Offset >= stmtFrom && tokens[at].TokenType == TSqlTokenType.References;
    }

    /// <summary>
    /// The word starts its line after a finished value at the statement's top level (`WHERE x = 1⏎se|`), where T-SQL's optional
    /// semicolon lets a new statement begin.
    /// </summary>
    private static bool StartsLineAfterValue(string text, IList<TSqlParserToken> tokens, int prevIdx, int wordStart, int stmtFrom)
    {
        if (prevIdx < 0 || tokens[prevIdx].Offset < stmtFrom) return false;
        var prev = tokens[prevIdx];
        var prevEnd = prev.Offset + prev.Text.Length;
        if (prevEnd > wordStart || text.AsSpan(prevEnd, wordStart - prevEnd).IndexOf('\n') < 0) return false;
        var type = prev.TokenType;
        // TOP's argument is followed by the select list: `SELECT TOP 10⏎co` is COUNT, not CONTINUE.
        if (EndsTopArgument(tokens, prevIdx, stmtFrom)) return false;
        var before = PrevNonTrivia(tokens, prevIdx);
        var beforeType = before >= 0 && tokens[before].Offset >= stmtFrom ? tokens[before].TokenType : TSqlTokenType.None;
        // A constraint's name is followed by its kind: `CONSTRAINT df⏎DEFAULT 0`.
        if (beforeType == TSqlTokenType.Constraint && IsQuotedOrPlainIdent(prev) && PrevNonTrivia(tokens, before) is var constraintOwner
            && !(constraintOwner >= 0 && (tokens[constraintOwner].TokenType is TSqlTokenType.Check or TSqlTokenType.Drop || IsWord(tokens, constraintOwner, "NOCHECK")
                // DROP CONSTRAINT a, CONSTRAINT b; DROP COLUMN a, CONSTRAINT b
                || (tokens[constraintOwner].TokenType == TSqlTokenType.Comma && StatementHasTopLevel(tokens, StatementFirst(tokens, stmtFrom), constraintOwner, TSqlTokenType.Drop)))))
            return false;
        // A finished value, or a word that ends a statement: `ORDER BY a DESC`, `COMMIT`, `BEGIN TRAN`, `SET NOCOUNT ON`, `RETURN`,
        // `DEFAULT VALUES`, `SET a = DEFAULT`, `ON DELETE CASCADE`, `NOCHECK CONSTRAINT ALL`, a label.
        var ends = IsQuotedOrPlainIdent(prev) || IsLiteral(type) || IsNiladicValue(type)
            || type is TSqlTokenType.Variable or TSqlTokenType.RightParenthesis or TSqlTokenType.Null or TSqlTokenType.End
                or TSqlTokenType.Asc or TSqlTokenType.Desc or TSqlTokenType.Commit or TSqlTokenType.Rollback or TSqlTokenType.Tran or TSqlTokenType.Transaction
                or TSqlTokenType.Return or TSqlTokenType.Break or TSqlTokenType.Continue or TSqlTokenType.Checkpoint or TSqlTokenType.Cascade or TSqlTokenType.Label
            || (type == TSqlTokenType.Values && beforeType == TSqlTokenType.Default)
            || (type == TSqlTokenType.Default && beforeType is TSqlTokenType.EqualsSign or TSqlTokenType.Set)
            || (type == TSqlTokenType.All && beforeType is TSqlTokenType.Constraint or TSqlTokenType.Trigger)
            || (type == TSqlTokenType.Option && beforeType == TSqlTokenType.Grant)
            || (type == TSqlTokenType.Database && beforeType == TSqlTokenType.On)
            || ((type == TSqlTokenType.On || IsContextKeyword(prev, "OFF")) && (StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Set) || beforeType == TSqlTokenType.EqualsSign))
            || EndsStatementWord(tokens, prev, before, beforeType, stmtFrom);
        // The word, not `prev`, must be outside every parenthesis: a `)` that closes one ends a value at the top level.
        return ends && InnermostOpenParen(tokens, prevIdx + 1, stmtFrom) < 0;
    }

    /// <summary>
    /// Keyword tokens that end a statement which is no query: `TO public`, `REPEATABLE READ`, `RECOVERY FULL`, `SAMPLE 50 PERCENT`,
    /// `PARTITION = ALL`, `CLOSE ALL`, `WITH CHECK OPTION`, `CLOSE MASTER KEY`, `AS DEFAULT`, `FILEGROUP fg DEFAULT`, `WITH VALUES`,
    /// `FOR BROWSE`, `REVERT`, `RECONFIGURE`, `SHUTDOWN`, `DECLARE @c CURSOR`.
    /// </summary>
    private static bool EndsStatementWord(IList<TSqlParserToken> tokens, TSqlParserToken prev, int before, TSqlTokenType beforeType, int stmtFrom)
    {
        bool Was(string word) => before >= 0 && tokens[before].Offset >= stmtFrom && IsContextKeyword(tokens[before], word);
        var first = StatementFirst(tokens, stmtFrom);
        var head = first >= 0 ? tokens[first].TokenType : TSqlTokenType.None;
        if (IsContextKeyword(prev, "PUBLIC"))
            return head is TSqlTokenType.Grant or TSqlTokenType.Deny or TSqlTokenType.Revoke && beforeType is TSqlTokenType.To or TSqlTokenType.From or TSqlTokenType.Comma;
        if (IsContextKeyword(prev, "READ")) return Was("REPEATABLE");
        if (IsContextKeyword(prev, "FULL")) return Was("RECOVERY");
        if (IsContextKeyword(prev, "PERCENT"))
            return before >= 0 && IsLiteral(beforeType) && IsWord(tokens, PrevNonTrivia(tokens, before), "SAMPLE");
        if (IsContextKeyword(prev, "ALL")) return beforeType == TSqlTokenType.EqualsSign || (beforeType == TSqlTokenType.Close && before == first);
        if (IsContextKeyword(prev, "OPTION")) return Was("CHECK");
        // `= PRIMARY` (a scoped configuration's value), `ON PRIMARY` (a table's filegroup)
        if (IsContextKeyword(prev, "PRIMARY"))
            return beforeType == TSqlTokenType.EqualsSign || ((beforeType == TSqlTokenType.On || Was("TEXTIMAGE_ON") || Was("FILESTREAM_ON")) && head is TSqlTokenType.Create or TSqlTokenType.Alter);
        // ALTER TABLE t ADD c int PRIMARY KEY, IDENTITY, UNIQUE or ROWGUIDCOL: a column's last option (not a table constraint's, whose columns follow).
        if (head == TSqlTokenType.Alter && ((IsContextKeyword(prev, "KEY") && Was("PRIMARY")) || IsContextKeyword(prev, "IDENTITY") || IsContextKeyword(prev, "UNIQUE")
                || (IsContextKeyword(prev, "ROWGUIDCOL") && beforeType is not (TSqlTokenType.Drop or TSqlTokenType.Add))))
            return AddedColumnItem(tokens, before, stmtFrom);
        // ALTER COLUMN c DROP ROWGUIDCOL, ALTER COLUMN c ADD ROWGUIDCOL
        if (IsContextKeyword(prev, "ROWGUIDCOL")) return beforeType is TSqlTokenType.Drop or TSqlTokenType.Add;
        if (IsContextKeyword(prev, "KEY")) return head is TSqlTokenType.Close or TSqlTokenType.Drop && Was("MASTER");
        if (IsContextKeyword(prev, "REPLICATION")) return beforeType == TSqlTokenType.For;
        if (IsContextKeyword(prev, "DEFAULT"))
            return (head is TSqlTokenType.Exec or TSqlTokenType.Execute && (beforeType == TSqlTokenType.Comma || (before >= 0 && IsQuotedOrPlainIdent(tokens[before]))))
                || head is TSqlTokenType.Create or TSqlTokenType.Alter
                && (beforeType == TSqlTokenType.As || (before >= 0 && IsQuotedOrPlainIdent(tokens[before]) && IsWord(tokens, PrevNonTrivia(tokens, before), "FILEGROUP")));
        if (IsContextKeyword(prev, "VALUES")) return beforeType == TSqlTokenType.With;
        if (IsContextKeyword(prev, "BROWSE")) return beforeType == TSqlTokenType.For;
        if (IsContextKeyword(prev, "CURSOR")) return head == TSqlTokenType.Declare && beforeType == TSqlTokenType.Variable;
        return IsContextKeyword(prev, "REVERT") || IsContextKeyword(prev, "RECONFIGURE") || IsContextKeyword(prev, "SHUTDOWN") || IsContextKeyword(prev, "SETUSER");
    }

    /// <summary>
    /// The ALTER TABLE ADD item that <paramref name="at"/> stands in is a column (`ADD c int CONSTRAINT pk PRIMARY KEY`), not a table
    /// constraint (`ADD PRIMARY KEY`, `ADD CONSTRAINT uq UNIQUE`), whose columns still follow.
    /// </summary>
    private static bool AddedColumnItem(IList<TSqlParserToken> tokens, int at, int stmtFrom)
    {
        var depth = 0;
        for (var i = at; i >= 0 && tokens[i].Offset >= stmtFrom; i = PrevNonTrivia(tokens, i))
        {
            var t = tokens[i].TokenType;
            if (t == TSqlTokenType.RightParenthesis) depth++;
            else if (t == TSqlTokenType.LeftParenthesis) depth--;
            else if (depth == 0 && t is TSqlTokenType.Comma or TSqlTokenType.Add)
            {
                var item = NextNonTrivia(tokens, i);
                return item >= 0 && IsQuotedOrPlainIdent(tokens[item]) && (t == TSqlTokenType.Add || StatementHasTopLevel(tokens, StatementFirst(tokens, stmtFrom), i, TSqlTokenType.Add));
            }
        }
        return false;
    }

    /// <summary>A line break stands between the token at <paramref name="prevIdx"/> and the word starting at <paramref name="wordStart"/>.</summary>
    private static bool WordStartsLine(string text, IList<TSqlParserToken> tokens, int prevIdx, int wordStart)
    {
        if (prevIdx < 0) return true;
        var prevEnd = tokens[prevIdx].Offset + tokens[prevIdx].Text.Length;
        return prevEnd <= wordStart && text.AsSpan(prevEnd, wordStart - prevEnd).IndexOf('\n') >= 0;
    }

    internal static TsqlHoverContext? ReadHover(string text, LanguagePosition position, string? defaultDatabase, CancellationToken cancellationToken = default) =>
        ReadHoverAsync(text, position, defaultDatabase, cancellationToken).GetAwaiter().GetResult();

    internal static async Task<TsqlHoverContext?> ReadHoverAsync(string text, LanguagePosition position, string? defaultDatabase, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var cursor = TsqlLanguageService.CompletionOffset(text, position);
        if (cursor < 0 || text.Length > TsqlLanguageService.MaxTextCharacters) return null;

        var parser = new TSql180Parser(initialQuotedIdentifiers: true);
        var tokens = parser.GetTokenStream(new StringReader(text), out _);
        if (tokens.Count == 0 || tokens.Count > MaxScriptTokens) return null;

        if (IsInsideCommentOrString(tokens, cursor)) return null;

        var at = FindHoverToken(tokens, cursor);
        if (at < 0) return null;

        var token = tokens[at];
        var (batchFrom, batchTo) = FindBatchBounds(tokens, text.Length, cursor);
        var tempTables = new Dictionary<string, LocalTable>(StringComparer.OrdinalIgnoreCase);
        var tableVars = new Dictionary<string, LocalTable>(StringComparer.OrdinalIgnoreCase);
        var scalarVars = new Dictionary<string, LocalVariable>(StringComparer.OrdinalIgnoreCase);
        var activeDatabase = await CollectScriptAndBatchLocalsAsync(tokens, text, cursor, batchFrom, defaultDatabase, tempTables, tableVars, scalarVars, cancellationToken);

        // Single-token hover for @var, @@global, or built-in type/function keywords (like CAST, CONVERT, LEFT, RIGHT, REPLACE, COALESCE, NULLIF, INT, etc.).
        if (token.TokenType == TSqlTokenType.Variable)
        {
            var range = TokenRange(text, token);
            return new TsqlHoverContext(range, [token.Text], 0, false, false, false, false, activeDatabase, [], [], [], tempTables, tableVars, scalarVars);
        }

        // Collect dotted chain around `at`.
        bool Trivia(int idx) => idx >= 0 && idx < tokens.Count && IsTrivia(tokens[idx]);
        int Back(int idx) { do idx--; while (Trivia(idx)); return idx; }
        int Ahead(int idx) { do idx++; while (Trivia(idx)); return idx; }
        bool IsType(int idx, TSqlTokenType t) => idx >= 0 && idx < tokens.Count && tokens[idx].TokenType == t;
        bool IsIdent(int idx) => idx >= 0 && idx < tokens.Count && IsIdentifierOrHoverable(tokens[idx]);

        var before = new List<int?>();
        var after = new List<int?>();
        int first = at, last = at;

        for (var cur = at; ;)
        {
            var dot = Back(cur);
            if (!IsType(dot, TSqlTokenType.Dot)) break;
            var prev = Back(dot);
            if (IsIdent(prev)) before.Insert(0, prev);
            else if (IsType(prev, TSqlTokenType.Dot) && IsIdent(Back(prev))) { prev = Back(prev); before.InsertRange(0, [prev, null]); }
            else break;
            cur = first = prev;
            if (before.Count > 6) return null;
        }
        for (var cur = at; ;)
        {
            var dot = Ahead(cur);
            if (!IsType(dot, TSqlTokenType.Dot)) break;
            var next = Ahead(dot);
            if (IsIdent(next)) after.Add(next);
            else if (IsType(next, TSqlTokenType.Dot) && IsIdent(Ahead(next))) { next = Ahead(next); after.AddRange([null, next]); }
            else break;
            cur = last = next;
            if (after.Count > 6) return null;
        }

        var parts = before.Append<int?>(at).Concat(after)
            .Select(idx => idx is { } i ? TsqlCatalog.Unquote(tokens[i].Text) : "")
            .ToList();
        if (parts.Count is 0 or > 4) return null;

        var hoveredIdx = before.Count;
        var hoverTokenRange = TokenRange(text, token);
        var isCall = IsType(Ahead(last), TSqlTokenType.LeftParenthesis);
        var prevNonTrivia = Back(first);
        var isUseDb = prevNonTrivia >= 0 && tokens[prevNonTrivia].TokenType == TSqlTokenType.Use;
        var isTypePos = IsTypePositionBefore(tokens, prevNonTrivia, batchFrom);
        var isObjectPos = isUseDb || IsObjectPositionBefore(tokens, prevNonTrivia, batchFrom);

        var (stmtFrom, stmtTo) = FindStatementBounds(tokens, batchFrom, batchTo, cursor, cancellationToken);
        var stmtScope = await ParseStatementScopeAsync(text, tokens, stmtFrom, stmtTo, token.Offset, token.Offset + token.Text.Length, cursor, tempTables, tableVars, cancellationToken);

        var sources = stmtScope.Sources;
        if (IsInOutputClause(tokens, prevNonTrivia, stmtFrom) && stmtScope.DmlTarget is { } dmlTarget)
        {
            var augmented = new List<TsqlSourceRef>(sources.Count + 2)
            {
                dmlTarget with { ExposureName = "inserted", RawQualifier = "inserted", HasExplicitAlias = true, Kind = "output" },
                dmlTarget with { ExposureName = "deleted", RawQualifier = "deleted", HasExplicitAlias = true, Kind = "output" }
            };
            augmented.AddRange(sources);
            sources = augmented;
        }

        return new TsqlHoverContext(
            hoverTokenRange,
            parts,
            hoveredIdx,
            isObjectPos,
            isCall,
            isTypePos,
            isUseDb,
            activeDatabase,
            sources,
            stmtScope.OuterSources,
            stmtScope.Ctes,
            tempTables,
            tableVars,
            scalarVars);
    }

    private static TsqlCompletionContext EmptyCompletion(LanguageRange range, string? db) =>
        new(TsqlSiteKind.None, TsqlObjectHint.Any, range, "", false, false, db, [], false, [], [], null, [], null,
            new HashSet<string>(StringComparer.Ordinal), [], new Dictionary<string, LocalTable>(),
            new Dictionary<string, LocalTable>(), new Dictionary<string, LocalVariable>(), false, false);

    // sys.synonyms can contain quoted parts with dots or escaped brackets. Only accept a local
    // one-, two- or three-part name, never a four-part linked-server reference.
    internal static TsqlObjectRef? SynonymName(string path)
    {
        if (path.Length is 0 or > 1035) return null;
        var tokens = new TSql180Parser(true).GetTokenStream(new StringReader(path), out var errors);
        if (errors.Count > 0) return null;
        var parts = new List<string>(3);
        var expectName = true;
        foreach (var token in tokens)
        {
            if (token.TokenType is TSqlTokenType.WhiteSpace or TSqlTokenType.EndOfFile) continue;
            if (expectName)
            {
                if (token.TokenType == TSqlTokenType.Dot && parts.Count == 1)
                {
                    parts.Add("");
                    continue;
                }
                if (parts.Count == 3 || !IsQuotedOrPlainIdent(token)
                    || Identifier.DecodeIdentifier(token.Text, out _) is not { Length: > 0 and <= 128 } name) return null;
                parts.Add(name);
            }
            else if (token.TokenType != TSqlTokenType.Dot) return null;
            expectName = !expectName;
        }
        return expectName ? null : new(parts.Count == 3 ? parts[0] : null, parts.Count >= 2 && parts[^2].Length > 0 ? parts[^2] : null, parts[^1]);
    }

    private static bool IsTrivia(TSqlParserToken token) =>
        token.TokenType is TSqlTokenType.WhiteSpace or TSqlTokenType.SingleLineComment or TSqlTokenType.MultilineComment;

    private static bool IsContextKeyword(TSqlParserToken token, string keyword) =>
        !string.IsNullOrEmpty(token.Text) && string.Equals(token.Text, keyword, StringComparison.OrdinalIgnoreCase);

    private static bool IsNameToken(TSqlParserToken token) =>
        token.TokenType is TSqlTokenType.Identifier or TSqlTokenType.QuotedIdentifier or TSqlTokenType.AsciiStringOrQuotedIdentifier;

    private static bool IsQuotedOrPlainIdent(TSqlParserToken token) =>
        token.TokenType == TSqlTokenType.Identifier
        || token.TokenType == TSqlTokenType.QuotedIdentifier
        || (token.TokenType == TSqlTokenType.AsciiStringOrQuotedIdentifier && token.Text.StartsWith('"'));

    private static bool IsIdentifierOrHoverable(TSqlParserToken token)
    {
        if (IsQuotedOrPlainIdent(token)) return true;
        if (token.TokenType == TSqlTokenType.Variable) return true;
        // Built-in functions / types that ScriptDom lexes as keyword tokens (LEFT, RIGHT, COALESCE, CONVERT, NULLIF, CURRENT_TIMESTAMP, etc.).
        if (!string.IsNullOrEmpty(token.Text) && (TsqlCatalog.FunctionMap.ContainsKey(token.Text) || TsqlCatalog.DataTypeMap.ContainsKey(token.Text)))
            return true;
        return false;
    }

    private static bool IsInsideCommentOrString(IList<TSqlParserToken> tokens, int cursor)
    {
        foreach (var token in tokens)
        {
            if (token.Offset > cursor) break;
            var len = token.Text?.Length ?? 0;
            var end = token.Offset + len;
            if (cursor < token.Offset || cursor > end) continue;
            if (token.TokenType == TSqlTokenType.SingleLineComment && cursor > token.Offset) return true;
            if (token.TokenType == TSqlTokenType.MultilineComment && cursor > token.Offset && (cursor < end || !token.Text!.EndsWith("*/", StringComparison.Ordinal)))
                return true;
            if (token.TokenType is TSqlTokenType.AsciiStringLiteral or TSqlTokenType.UnicodeStringLiteral)
            {
                // Caret strictly inside '...' or at end of unterminated string literal.
                if (cursor > token.Offset && (cursor < end || !IsTerminatedString(token.Text!))) return true;
            }
            if (token.TokenType == TSqlTokenType.AsciiStringOrQuotedIdentifier && token.Text!.StartsWith('\''))
            {
                if (cursor > token.Offset && (cursor < end || !IsTerminatedString(token.Text!))) return true;
            }
            if (token.TokenType == TSqlTokenType.None && token.Text is { Length: > 0 } err)
            {
                if (err[0] == '\'' || (err.Length >= 2 && (err[0] is 'N' or 'n') && err[1] == '\'')) return true;
                if (err.StartsWith("/*", StringComparison.Ordinal)) return true;
            }
        }
        return false;
    }

    private static bool IsTerminatedString(string text)
    {
        var start = text.StartsWith("N'", StringComparison.OrdinalIgnoreCase) ? 2 : 1;
        return text.Length > start && text[^1] == '\'';
    }

    private static LanguageRange TokenRange(string text, TSqlParserToken token) =>
        new(DefinitionNames.PositionOf(text, token.Offset), DefinitionNames.PositionOf(text, token.Offset + (token.Text?.Length ?? 0)));

    private static int FindHoverToken(IList<TSqlParserToken> tokens, int offset)
    {
        var after = -1;
        for (var i = 0; i < tokens.Count; i++)
        {
            var token = tokens[i];
            if (token.Offset > offset) break;
            var end = token.Offset + (token.Text?.Length ?? 0);
            if (offset < end) return IsIdentifierOrHoverable(token) ? i : after;
            if (offset == end && IsIdentifierOrHoverable(token)) after = i;
        }
        return after;
    }

    private static (int From, int To) FindBatchBounds(IList<TSqlParserToken> tokens, int textLength, int cursor)
    {
        var from = 0;
        var to = textLength;
        for (var i = 0; i < tokens.Count; i++)
        {
            var token = tokens[i];
            if (token.TokenType != TSqlTokenType.Go) continue;
            if (token.Offset >= cursor) { to = token.Offset; break; }
            var after = token.Offset + token.Text.Length;
            var next = i + 1;
            while (next < tokens.Count && tokens[next].TokenType == TSqlTokenType.WhiteSpace && !tokens[next].Text.Contains('\n')) next++;
            if (next < tokens.Count && tokens[next].TokenType == TSqlTokenType.Integer) after = tokens[next].Offset + tokens[next].Text.Length;
            if (after <= cursor) from = after;
        }
        return (from, to);
    }

    private static (int From, int To) FindStatementBounds(IList<TSqlParserToken> tokens, int batchFrom, int batchTo, int cursor, CancellationToken cancellationToken = default)
    {
        var bounds = new List<int> { batchFrom };
        var depth = 0;
        var caseDepth = 0;
        var prevNonTrivia = TSqlTokenType.None;
        var prevNonTriviaIdx = -1;
        var activeStatement = TSqlTokenType.None;
        for (var i = 0; i < tokens.Count; i++)
        {
            if ((i & 255) == 0) cancellationToken.ThrowIfCancellationRequested();
            var token = tokens[i];
            if (token.Offset < batchFrom) continue;
            if (token.Offset >= batchTo) break;
            if (IsTrivia(token)) continue;
            if (token.TokenType == TSqlTokenType.LeftParenthesis) depth++;
            else if (token.TokenType == TSqlTokenType.RightParenthesis) depth = Math.Max(0, depth - 1);
            else if (token.TokenType == TSqlTokenType.Semicolon)
            {
                bounds.Add(token.Offset + 1);
                depth = 0;
                caseDepth = 0;
                activeStatement = TSqlTokenType.None;
            }
            else if (depth == 0 && token.TokenType == TSqlTokenType.Case)
            {
                caseDepth++;
            }
            else if (depth == 0 && token.TokenType == TSqlTokenType.End)
            {
                if (caseDepth > 0)
                {
                    caseDepth--;
                }
                else
                {
                    bounds.Add(token.Offset);
                    var afterEnd = token.Offset + (token.Text?.Length ?? 0);
                    var next = NextNonTrivia(tokens, i);
                    if (next >= 0 && tokens[next].Offset < batchTo
                        && (IsContextKeyword(tokens[next], "TRY") || IsContextKeyword(tokens[next], "CATCH")))
                    {
                        afterEnd = tokens[next].Offset + (tokens[next].Text?.Length ?? 0);
                        i = next;
                        token = tokens[next];
                    }
                    bounds.Add(afterEnd);
                    activeStatement = TSqlTokenType.None;
                }
            }
            else if (depth == 0 && caseDepth == 0 && token.TokenType == TSqlTokenType.Else)
            {
                bounds.Add(token.Offset);
                bounds.Add(token.Offset + (token.Text?.Length ?? 0));
                activeStatement = TSqlTokenType.None;
            }
            else if (depth == 0 && StatementStarters.Contains(token.TokenType))
            {
                var isFirstInBatch = token.Offset == batchFrom || prevNonTrivia == TSqlTokenType.None;
                // Don't split WITH inside table hints `FROM t WITH (NOLOCK)`, SET inside UPDATE/MERGE,
                // SELECT/INSERT/UPDATE/DELETE/MERGE attached to a leading WITH CTE, or SELECT after UNION/AS/INSERT.
                var isWithBody = activeStatement == TSqlTokenType.With && prevNonTrivia == TSqlTokenType.RightParenthesis;
                // A permission (`GRANT SELECT, INSERT ON`, `REVOKE GRANT OPTION FOR EXECUTE`) and `WITH GRANT OPTION` belong to their GRANT.
                var isPermission = (activeStatement is TSqlTokenType.Grant or TSqlTokenType.Deny or TSqlTokenType.Revoke
                        && prevNonTrivia is TSqlTokenType.Grant or TSqlTokenType.Deny or TSqlTokenType.Revoke or TSqlTokenType.Comma or TSqlTokenType.For)
                    || (token.TokenType == TSqlTokenType.Grant && prevNonTrivia is TSqlTokenType.With or TSqlTokenType.Revoke);
                var isSubClause = isPermission || token.TokenType switch
                {
                    // `TOP 5 WITH TIES` belongs to its SELECT too, and `GRANT ... TO public WITH GRANT OPTION` to its GRANT.
                    TSqlTokenType.With => activeStatement != TSqlTokenType.None
                        && (prevNonTrivia is TSqlTokenType.Identifier or TSqlTokenType.QuotedIdentifier or TSqlTokenType.AsciiStringOrQuotedIdentifier or TSqlTokenType.RightParenthesis
                            || (activeStatement == TSqlTokenType.Grant && prevNonTriviaIdx >= 0 && IsContextKeyword(tokens[prevNonTriviaIdx], "PUBLIC"))
                            || (NextNonTrivia(tokens, i) is var ties and >= 0 && string.Equals(tokens[ties].Text, "TIES", StringComparison.OrdinalIgnoreCase))),
                    // A key's `ON DELETE SET NULL` belongs to its CREATE or ALTER.
                    TSqlTokenType.Set => activeStatement is TSqlTokenType.Update or TSqlTokenType.Merge
                        || (activeStatement is TSqlTokenType.Create or TSqlTokenType.Alter && prevNonTrivia is TSqlTokenType.Delete or TSqlTokenType.Update),
                    TSqlTokenType.Select => isWithBody || prevNonTrivia is TSqlTokenType.Union or TSqlTokenType.All or TSqlTokenType.Except or TSqlTokenType.Intersect or TSqlTokenType.As or TSqlTokenType.RightParenthesis or TSqlTokenType.Into or TSqlTokenType.Insert,
                    // A trigger's events (`AFTER INSERT, UPDATE`, `INSTEAD OF DELETE`) and a key's actions (`ON DELETE CASCADE`) belong to their CREATE.
                    TSqlTokenType.Insert or TSqlTokenType.Update or TSqlTokenType.Delete => isWithBody || prevNonTrivia is TSqlTokenType.Then || (prevNonTriviaIdx >= 0 && IsContextKeyword(tokens[prevNonTriviaIdx], "MATCHED"))
                        || (activeStatement is TSqlTokenType.Create or TSqlTokenType.Alter && (prevNonTrivia is TSqlTokenType.For or TSqlTokenType.Comma or TSqlTokenType.On or TSqlTokenType.Of
                            || (prevNonTriviaIdx >= 0 && IsContextKeyword(tokens[prevNonTriviaIdx], "AFTER")))),
                    // A module's `WITH EXECUTE AS OWNER` belongs to its CREATE; a standalone `EXECUTE AS LOGIN = ...` is a statement.
                    TSqlTokenType.Exec or TSqlTokenType.Execute => activeStatement is TSqlTokenType.Create or TSqlTokenType.Alter
                        && prevNonTrivia is TSqlTokenType.With or TSqlTokenType.Comma && NextNonTrivia(tokens, i) is var execAs and >= 0 && tokens[execAs].TokenType == TSqlTokenType.As,
                    // `DROP TABLE IF EXISTS`, `ALTER TABLE t DROP COLUMN IF EXISTS`: the IF follows the object's kind, right after DROP.
                    TSqlTokenType.If => activeStatement is TSqlTokenType.Drop or TSqlTokenType.Alter && prevNonTriviaIdx >= 0
                        && NextNonTrivia(tokens, i) is var exists and >= 0 && tokens[exists].TokenType == TSqlTokenType.Exists
                        && (prevNonTrivia is TSqlTokenType.Column or TSqlTokenType.Constraint
                            || (PrevNonTrivia(tokens, prevNonTriviaIdx) is var dropIdx and >= 0 && tokens[dropIdx].TokenType == TSqlTokenType.Drop)),
                    // ALTER's own DROP (`ALTER TABLE t DROP COLUMN a`, `ALTER ROLE r DROP MEMBER u`), not a DROP statement's object kind.
                    TSqlTokenType.Drop => activeStatement == TSqlTokenType.Alter && NextNonTrivia(tokens, i) is var dropped and >= 0
                        && (tokens[dropped].TokenType is TSqlTokenType.Column or TSqlTokenType.Constraint || IsContextKeyword(tokens[dropped], "MEMBER")
                            || IsContextKeyword(tokens[dropped], "PERIOD") || tokens[dropped].TokenType == TSqlTokenType.File || IsContextKeyword(tokens[dropped], "FILEGROUP")),
                    // `OFFSET 5 ROWS FETCH NEXT ...` is the query's paging, not a cursor's FETCH.
                    TSqlTokenType.Fetch => prevNonTriviaIdx >= 0 && (IsContextKeyword(tokens[prevNonTriviaIdx], "ROWS") || IsContextKeyword(tokens[prevNonTriviaIdx], "ROW"))
                        && !(NextNonTrivia(tokens, i) is var direction and >= 0 && NextNonTrivia(tokens, direction) is var afterDirection and >= 0
                            && tokens[afterDirection].TokenType == TSqlTokenType.From),
                    // A join hint (`INNER MERGE JOIN`) and a partition function's `MERGE RANGE` are no MERGE statement.
                    TSqlTokenType.Merge => isWithBody || (NextNonTrivia(tokens, i) is var afterMerge and >= 0
                        && (tokens[afterMerge].TokenType == TSqlTokenType.Join || IsContextKeyword(tokens[afterMerge], "RANGE"))),
                    _ => false
                };
                if (!isSubClause)
                {
                    if (!isFirstInBatch) bounds.Add(token.Offset);
                    caseDepth = 0;
                    activeStatement = token.TokenType;
                    if (token.TokenType == TSqlTokenType.Begin)
                    {
                        var next = NextNonTrivia(tokens, i);
                        if (next >= 0 && tokens[next].Offset < batchTo
                            && (IsContextKeyword(tokens[next], "TRY") || IsContextKeyword(tokens[next], "CATCH")))
                        {
                            bounds.Add(tokens[next].Offset + (tokens[next].Text?.Length ?? 0));
                            activeStatement = TSqlTokenType.None;
                            i = next;
                            token = tokens[next];
                        }
                    }
                }
                else if (isWithBody)
                {
                    // Transition from leading CTE header into its attached DML/SELECT statement so e.g. `WITH c AS (...) UPDATE t SET ...` keeps SET attached!
                    activeStatement = token.TokenType;
                }
            }
            prevNonTrivia = token.TokenType;
            prevNonTriviaIdx = i;
        }
        bounds.Add(batchTo);
        bounds = [.. bounds.Distinct().Order()];
        if (bounds.Count < 2) return (batchFrom, batchTo);
        var idx = bounds.FindLastIndex(b => b < cursor);
        if (idx < 0) idx = 0;
        if (idx >= bounds.Count - 1) idx = Math.Max(0, bounds.Count - 2);
        return (bounds[idx], bounds[idx + 1]);
    }

    private static (int Start, int End, string Typed, bool Quoted, int BeforeWordIdx, bool ParenAhead)
        ReadWordAtCaret(string text, IList<TSqlParserToken> tokens, int cursor)
    {
        // Find the token containing or immediately ending at cursor.
        var hit = -1;
        for (var i = 0; i < tokens.Count; i++)
        {
            var t = tokens[i];
            if (t.Offset > cursor) break;
            var end = t.Offset + (t.Text?.Length ?? 0);
            if (cursor > t.Offset && cursor < end) { hit = i; break; }
            if (cursor == end && !IsTrivia(t) && t.TokenType != TSqlTokenType.EndOfFile) hit = i;
        }

        int start = cursor, endPos = cursor;
        string typed = "";
        bool quoted = false;
        int beforeIdx;

        if (hit >= 0)
        {
            var tok = tokens[hit];
            var tokEnd = tok.Offset + (tok.Text?.Length ?? 0);

            if (tok.TokenType == TSqlTokenType.QuotedIdentifier && tok.Text is { Length: > 0 } qText && qText.StartsWith('['))
            {
                // Auto-closed `[Fir|]` or complete `[Fir]|` -> replace whole bracketed token so `]` is never doubled.
                start = tok.Offset;
                endPos = tokEnd;
                var insideBeforeCursor = cursor <= tok.Offset + 1 ? "" : text[(tok.Offset + 1)..Math.Min(cursor, tokEnd - (qText.EndsWith(']') ? 1 : 0))];
                typed = insideBeforeCursor.Replace("]]", "]", StringComparison.Ordinal);
                quoted = true;
                beforeIdx = PrevNonTrivia(tokens, hit);
            }
            else if (tok.TokenType == TSqlTokenType.AsciiStringOrQuotedIdentifier && tok.Text is { Length: > 0 } dText && dText.StartsWith('"'))
            {
                start = tok.Offset;
                endPos = tokEnd;
                var insideBeforeCursor = cursor <= tok.Offset + 1 ? "" : text[(tok.Offset + 1)..Math.Min(cursor, tokEnd - (dText.EndsWith('"') ? 1 : 0))];
                typed = insideBeforeCursor.Replace("\"\"", "\"", StringComparison.Ordinal);
                quoted = true;
                beforeIdx = PrevNonTrivia(tokens, hit);
            }
            else if (tok.TokenType == TSqlTokenType.None && tok.Text is { Length: > 0 } err && (err[0] == '[' || err[0] == '"'))
            {
                // Unclosed `[Fir|` or `"Fir|` or empty auto-closed `[|]` tokenized as error token
                start = tok.Offset;
                var endsWithClose = err[0] == '[' ? err.EndsWith(']') : err.Length > 1 && err.EndsWith('"');
                if (endsWithClose && cursor <= tokEnd) endPos = tokEnd;
                else if (err[0] == '[' && cursor < text.Length && text[cursor] == ']') endPos = cursor + 1;
                else if (err[0] == '"' && cursor < text.Length && text[cursor] == '"') endPos = cursor + 1;
                else endPos = cursor;
                var sliceEnd = Math.Min(cursor, endsWithClose ? tokEnd - 1 : tokEnd);
                var raw = sliceEnd > tok.Offset + 1 ? text[(tok.Offset + 1)..sliceEnd] : "";
                typed = err[0] == '[' ? raw.Replace("]]", "]", StringComparison.Ordinal) : raw.Replace("\"\"", "\"", StringComparison.Ordinal);
                quoted = true;
                beforeIdx = PrevNonTrivia(tokens, hit);
            }
            else if (tok.TokenType == TSqlTokenType.Variable || tok.Text == "@" || tok.Text == "@@")
            {
                start = tok.Offset;
                endPos = cursor;
                typed = text[start..cursor];
                beforeIdx = PrevNonTrivia(tokens, hit);
                // Handle split `@` + `@` if ScriptDom tokenized them separately.
                if (typed == "@" && beforeIdx >= 0 && tokens[beforeIdx].Text == "@" && tokens[beforeIdx].Offset + 1 == start)
                {
                    start = tokens[beforeIdx].Offset;
                    typed = "@@";
                    beforeIdx = PrevNonTrivia(tokens, beforeIdx);
                }
            }
            else if (IsWordToken(tok))
            {
                start = tok.Offset;
                endPos = cursor;
                typed = text[start..cursor];
                beforeIdx = PrevNonTrivia(tokens, hit);
                // Check if immediately preceded by an unclosed `[` or `@` or `@@` (in case lexer split them).
                if (beforeIdx >= 0 && tokens[beforeIdx].Offset + (tokens[beforeIdx].Text?.Length ?? 0) == start)
                {
                    var prevText = tokens[beforeIdx].Text;
                    if (prevText is "[" or "\"")
                    {
                        start = tokens[beforeIdx].Offset;
                        quoted = true;
                        beforeIdx = PrevNonTrivia(tokens, beforeIdx);
                    }
                    else if (prevText is "@" or "@@")
                    {
                        start = tokens[beforeIdx].Offset;
                        typed = prevText + typed;
                        beforeIdx = PrevNonTrivia(tokens, beforeIdx);
                    }
                }
            }
            else if (tok.Text == "[")
            {
                start = tok.Offset;
                endPos = cursor;
                // Check if next character/token is `]` (empty auto-closed `[|]`)
                if (cursor < text.Length && text[cursor] == ']')
                    endPos = cursor + 1;
                else if (hit + 1 < tokens.Count && tokens[hit + 1].Offset == cursor && tokens[hit + 1].Text == "]")
                    endPos = tokens[hit + 1].Offset + 1;
                quoted = true;
                typed = "";
                beforeIdx = PrevNonTrivia(tokens, hit);
            }
            else if (cursor > 0 && cursor < text.Length && text[cursor - 1] == '[' && text[cursor] == ']')
            {
                start = cursor - 1;
                endPos = cursor + 1;
                quoted = true;
                typed = "";
                beforeIdx = PrevNonTrivia(tokens, hit);
            }
            else
            {
                beforeIdx = hit;
            }
        }
        else
        {
            // Caret is in whitespace, at start of document, or inside a lex-error token omitted by ScriptDom (e.g. empty `[]`).
            if (cursor > 0 && text[cursor - 1] == '[')
            {
                start = cursor - 1;
                endPos = cursor < text.Length && text[cursor] == ']' ? cursor + 1 : cursor;
                quoted = true;
                typed = "";
            }
            beforeIdx = -1;
            for (var i = 0; i < tokens.Count; i++)
            {
                var t = tokens[i];
                if (t.Offset >= start) break;
                if (!IsTrivia(t) && t.TokenType != TSqlTokenType.EndOfFile) beforeIdx = i;
            }
        }

        // Check if next non-trivia token after endPos is `(`.
        var parenAhead = false;
        for (var i = 0; i < tokens.Count; i++)
        {
            if (tokens[i].Offset < endPos) continue;
            if (IsTrivia(tokens[i])) continue;
            parenAhead = tokens[i].TokenType == TSqlTokenType.LeftParenthesis;
            break;
        }

        return (start, endPos, typed, quoted, beforeIdx, parenAhead);
    }

    private static bool IsWordToken(TSqlParserToken token)
    {
        if (string.IsNullOrEmpty(token.Text)) return false;
        if (token.TokenType is TSqlTokenType.Identifier or TSqlTokenType.Variable) return true;
        // Keyword tokens that user might be typing as prefix of an identifier or keyword (e.g. `ord` or `in` or `use` or `year`).
        var first = token.Text[0];
        return char.IsLetter(first) || first is '_' or '#' or '@';
    }

    private static int PrevNonTrivia(IList<TSqlParserToken> tokens, int idx)
    {
        for (var i = idx - 1; i >= 0; i--)
            if (!IsTrivia(tokens[i]) && tokens[i].TokenType != TSqlTokenType.EndOfFile) return i;
        return -1;
    }

    private static int NextNonTrivia(IList<TSqlParserToken> tokens, int idx)
    {
        for (var i = idx + 1; i < tokens.Count; i++)
            if (!IsTrivia(tokens[i]) && tokens[i].TokenType != TSqlTokenType.EndOfFile) return i;
        return -1;
    }

    /// <summary>Scans the script before <paramref name="cursor"/> for mid-script USE, script-wide #temp / ##global_temp
    /// tables (persisting across GO), and current-batch @table / @scalar variables &amp; proc/func parameters.</summary>
    private static async Task<string?> CollectScriptAndBatchLocalsAsync(
        IList<TSqlParserToken> tokens,
        string text,
        int cursor,
        int batchFrom,
        string? activeDatabase,
        Dictionary<string, LocalTable> tempTables,
        Dictionary<string, LocalTable> tableVars,
        Dictionary<string, LocalVariable> scalarVars,
        CancellationToken cancellationToken = default)
    {
        var selectIntoParses = 0;
        for (var i = 0; i < tokens.Count; i++)
        {
            if ((i & 255) == 0) cancellationToken.ThrowIfCancellationRequested();
            var token = tokens[i];
            if (token.Offset >= cursor) break;
            if (IsTrivia(token)) continue;
            var inCurrentBatch = token.Offset >= batchFrom;

            // Mid-script USE <db>
            if (token.TokenType == TSqlTokenType.Use)
            {
                var next = NextNonTrivia(tokens, i);
                if (next >= 0 && tokens[next].Offset < cursor && IsQuotedOrPlainIdent(tokens[next]))
                {
                    var afterDb = NextNonTrivia(tokens, next);
                    if (afterDb < 0 || tokens[afterDb].TokenType != TSqlTokenType.LeftParenthesis)
                    {
                        var dbName = TsqlCatalog.Unquote(tokens[next].Text);
                        if (dbName.Length is > 0 and <= 128) activeDatabase = dbName;
                    }
                }
                continue;
            }

            // CREATE TABLE #temp (...) / ##global_temp (...) — persists across GO batches!
            if (token.TokenType == TSqlTokenType.Create)
            {
                var next = NextNonTrivia(tokens, i);
                if (next >= 0 && tokens[next].TokenType == TSqlTokenType.Table)
                {
                    var nameIdx = NextNonTrivia(tokens, next);
                    if (nameIdx >= 0 && tokens[nameIdx].Offset < cursor && IsQuotedOrPlainIdent(tokens[nameIdx]))
                    {
                        var tableName = TsqlCatalog.Unquote(tokens[nameIdx].Text);
                        if (tableName.StartsWith('#') && tempTables.Count < MaxLocalTables)
                        {
                            var openParen = NextNonTrivia(tokens, nameIdx);
                            if (openParen >= 0 && tokens[openParen].TokenType == TSqlTokenType.LeftParenthesis)
                            {
                                var cols = ParseColumnDefinitionList(tokens, openParen, cursor, out var endIdx);
                                tempTables[tableName] = new LocalTable(tableName, false, cols);
                                i = endIdx;
                            }
                        }
                    }
                }
                else if (inCurrentBatch && next >= 0 && (tokens[next].TokenType is TSqlTokenType.Procedure or TSqlTokenType.Proc or TSqlTokenType.Function))
                {
                    ScanRoutineParameters(tokens, next, cursor, tableVars, scalarVars);
                }
                continue;
            }

            // ALTER PROC / FUNCTION parameters in current batch
            if (inCurrentBatch && token.TokenType == TSqlTokenType.Alter)
            {
                var next = NextNonTrivia(tokens, i);
                if (next >= 0 && (tokens[next].TokenType is TSqlTokenType.Procedure or TSqlTokenType.Proc or TSqlTokenType.Function))
                    ScanRoutineParameters(tokens, next, cursor, tableVars, scalarVars);
                continue;
            }

            // DROP TABLE [IF EXISTS] #temp [, #temp2, ...]
            if (token.TokenType == TSqlTokenType.Drop)
            {
                var next = NextNonTrivia(tokens, i);
                if (next >= 0 && tokens[next].TokenType == TSqlTokenType.Table)
                {
                    var cur = NextNonTrivia(tokens, next);
                    if (cur >= 0 && tokens[cur].TokenType == TSqlTokenType.If)
                    {
                        cur = NextNonTrivia(tokens, cur);
                        if (cur >= 0 && tokens[cur].TokenType == TSqlTokenType.Exists) cur = NextNonTrivia(tokens, cur);
                    }
                    while (cur >= 0 && tokens[cur].Offset < cursor && IsQuotedOrPlainIdent(tokens[cur]))
                    {
                        var dropped = TsqlCatalog.Unquote(tokens[cur].Text);
                        if (dropped.StartsWith('#')) tempTables.Remove(dropped);
                        var after = NextNonTrivia(tokens, cur);
                        if (after >= 0 && tokens[after].TokenType == TSqlTokenType.Comma)
                        {
                            cur = NextNonTrivia(tokens, after);
                            continue;
                        }
                        break;
                    }
                }
                continue;
            }

            // SELECT ... INTO #temp FROM ... — persists across GO batches!
            if (token.TokenType == TSqlTokenType.Into && tempTables.Count < MaxLocalTables)
            {
                var prev = PrevNonTrivia(tokens, i);
                // Ignore INSERT INTO and OUTPUT ... INTO (only capture SELECT ... INTO #temp)
                if (prev >= 0 && tokens[prev].TokenType is not (TSqlTokenType.Insert or TSqlTokenType.Merge))
                {
                    var nameIdx = NextNonTrivia(tokens, i);
                    if (nameIdx >= 0 && tokens[nameIdx].Offset < cursor && IsQuotedOrPlainIdent(tokens[nameIdx]))
                    {
                        var tableName = TsqlCatalog.Unquote(tokens[nameIdx].Text);
                        if (tableName.StartsWith('#'))
                        {
                            var (parsed, usedParse) = await ParseSelectIntoTempAsync(text, tokens, i, cursor, tableName, activeDatabase, tempTables, inCurrentBatch ? tableVars : null, selectIntoParses, cancellationToken);
                            if (usedParse) selectIntoParses++;
                            if (parsed is not null) tempTables[tableName] = parsed;
                        }
                    }
                }
                continue;
            }

            // DECLARE @var TYPE / DECLARE @tbl TABLE (...) — scoped ONLY to current GO batch!
            if (inCurrentBatch && token.TokenType == TSqlTokenType.Declare)
            {
                i = ScanDeclareStatement(tokens, i, cursor, tableVars, scalarVars);
            }
        }
        return activeDatabase;
    }

    private static async Task<(LocalTable? Table, bool UsedParse)> ParseSelectIntoTempAsync(
        string text,
        IList<TSqlParserToken> tokens,
        int intoIdx,
        int cursor,
        string tableName,
        string? activeDatabase,
        IReadOnlyDictionary<string, LocalTable> tempTables,
        IReadOnlyDictionary<string, LocalTable>? tableVars,
        int selectIntoParses,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        // Find enclosing SELECT (and optional leading WITH CTE) before intoIdx.
        var selectIdx = -1;
        var depth = 0;
        for (var j = intoIdx - 1; j >= 0; j--)
        {
            var t = tokens[j].TokenType;
            if (IsTrivia(tokens[j])) continue;
            if (t == TSqlTokenType.RightParenthesis) depth++;
            else if (t == TSqlTokenType.LeftParenthesis) depth = Math.Max(0, depth - 1);
            else if (depth == 0)
            {
                if (t == TSqlTokenType.Select) { selectIdx = j; break; }
                if (t is TSqlTokenType.Semicolon or TSqlTokenType.Go or TSqlTokenType.Insert || IsContextKeyword(tokens[j], "OUTPUT")) return (null, false);
            }
        }
        if (selectIdx < 0) return (null, false);

        // If preceded by a leading WITH CTE (`WITH c AS (...) SELECT ... INTO #t`), include the WITH header.
        var startIdx = selectIdx;
        var beforeSelect = PrevNonTrivia(tokens, selectIdx);
        if (beforeSelect >= 0 && tokens[beforeSelect].TokenType == TSqlTokenType.RightParenthesis)
        {
            var d = 0;
            for (var j = beforeSelect; j >= 0; j--)
            {
                var t = tokens[j].TokenType;
                if (IsTrivia(tokens[j])) continue;
                if (t == TSqlTokenType.RightParenthesis) d++;
                else if (t == TSqlTokenType.LeftParenthesis) d = Math.Max(0, d - 1);
                else if (d == 0)
                {
                    if (t == TSqlTokenType.With) { startIdx = j; break; }
                    if (t is TSqlTokenType.Semicolon or TSqlTokenType.Go || StatementStarters.Contains(t)) break;
                }
            }
        }

        // Find end of this SELECT INTO statement (semicolon, GO, next statement starter at depth 0, or cursor).
        var endOffset = cursor;
        depth = 0;
        for (var j = intoIdx + 1; j < tokens.Count && tokens[j].Offset < cursor; j++)
        {
            var t = tokens[j].TokenType;
            if (IsTrivia(tokens[j])) continue;
            if (t == TSqlTokenType.LeftParenthesis) depth++;
            else if (t == TSqlTokenType.RightParenthesis) depth = Math.Max(0, depth - 1);
            else if (depth == 0 && (t is TSqlTokenType.Semicolon or TSqlTokenType.Go || StatementStarters.Contains(t)))
            {
                endOffset = tokens[j].Offset;
                break;
            }
        }

        var usedParse = false;
        if (selectIntoParses < MaxSelectIntoParses)
        {
            usedParse = true;
            var snippet = text[tokens[startIdx].Offset..endOffset];
            var parser = new TSql180Parser(initialQuotedIdentifiers: true);
            var stmtTokens = parser.GetTokenStream(new StringReader(snippet), out var errors);
            if (errors.Count == 0 && TsqlLanguageService.BoundedCompletionSyntax(stmtTokens))
            {
                var (fragment, parseErrors) = await RunOnParseThreadAsync(() =>
                {
                    var parsed = parser.Parse(stmtTokens, out var pe);
                    return (parsed, pe);
                }, cancellationToken);
                if (parseErrors.Count == 0 && fragment is TSqlScript { Batches: [{ Statements: [SelectStatement selectStmt, ..] }, ..] })
                {
                    var localCtes = new Dictionary<string, TsqlCteInfo>(StringComparer.OrdinalIgnoreCase);
                    var tv = tableVars ?? new Dictionary<string, LocalTable>(StringComparer.OrdinalIgnoreCase);
                    if (selectStmt.WithCtesAndXmlNamespaces?.CommonTableExpressions is { Count: > 0 } cteNodes)
                    {
                        foreach (var cte in cteNodes)
                        {
                            var cteName = cte.ExpressionName?.Value;
                            if (string.IsNullOrEmpty(cteName)) continue;
                            var explicitCols = cte.Columns?.Select(c => new LocalColumn(c.Value)).ToList() ?? [];
                            if (explicitCols.Count > 0)
                            {
                                localCtes[cteName] = new TsqlCteInfo(cteName, explicitCols, false, []);
                            }
                            else if (cte.QueryExpression is not null)
                            {
                                var (cCols, cStar, cSources) = ExtractQueryProjection(cte.QueryExpression, snippet, localCtes, tempTables, tv, cte.Columns);
                                localCtes[cteName] = new TsqlCteInfo(cteName, cCols, cStar, StampDatabase(cSources, activeDatabase));
                            }
                        }
                    }
                    if (selectStmt.QueryExpression is QuerySpecification spec)
                    {
                        var (cols, hasStar, starSources) = ExtractQueryProjection(spec, snippet, localCtes, tempTables, tv);
                        return (new LocalTable(tableName, false, cols, StampDatabase(starSources, activeDatabase), hasStar), usedParse);
                    }
                }
            }
        }

        // Token fallback: scan projected column names between SELECT and INTO.
        var fallbackCols = new List<LocalColumn>();
        var sawStar = false;
        depth = 0;
        for (var j = selectIdx + 1; j < intoIdx; j++)
        {
            var tok = tokens[j];
            if (IsTrivia(tok)) continue;
            if (tok.TokenType == TSqlTokenType.LeftParenthesis) { depth++; continue; }
            if (tok.TokenType == TSqlTokenType.RightParenthesis) { depth = Math.Max(0, depth - 1); continue; }
            if (depth > 0) continue;
            if (tok.TokenType == TSqlTokenType.Star) sawStar = true;
            else if (tok.TokenType == TSqlTokenType.Comma)
            {
                var prev = PrevNonTrivia(tokens, j);
                if (prev > selectIdx && IsQuotedOrPlainIdent(tokens[prev]))
                    fallbackCols.Add(new LocalColumn(TsqlCatalog.Unquote(tokens[prev].Text)));
            }
        }
        var lastBeforeInto = PrevNonTrivia(tokens, intoIdx);
        if (lastBeforeInto > selectIdx && IsQuotedOrPlainIdent(tokens[lastBeforeInto]))
            fallbackCols.Add(new LocalColumn(TsqlCatalog.Unquote(tokens[lastBeforeInto].Text)));
        return (new LocalTable(tableName, false, fallbackCols, null, sawStar), usedParse);
    }

    private static IReadOnlyList<TsqlSourceRef> StampDatabase(IReadOnlyList<TsqlSourceRef> sources, string? activeDatabase)
    {
        if (string.IsNullOrEmpty(activeDatabase) || sources.Count == 0) return sources;
        var stamped = new List<TsqlSourceRef>(sources.Count);
        foreach (var src in sources)
        {
            var nextObj = src.ObjectRef is { Database: null } obj ? obj with { Database = activeDatabase } : src.ObjectRef;
            var nextStar = src.StarSources is { Count: > 0 } nested ? StampDatabase(nested, activeDatabase) : src.StarSources;
            stamped.Add(src with { ObjectRef = nextObj, StarSources = nextStar });
        }
        return stamped;
    }

    private static int ScanDeclareStatement(
        IList<TSqlParserToken> tokens,
        int declareIdx,
        int cursor,
        Dictionary<string, LocalTable> tableVars,
        Dictionary<string, LocalVariable> scalarVars)
    {
        var i = NextNonTrivia(tokens, declareIdx);
        while (i >= 0 && tokens[i].Offset < cursor)
        {
            if (tokens[i].TokenType != TSqlTokenType.Variable) break;
            var varName = tokens[i].Text;
            var cur = NextNonTrivia(tokens, i);
            if (cur < 0 || tokens[cur].Offset >= cursor) break;
            if (tokens[cur].TokenType == TSqlTokenType.As) cur = NextNonTrivia(tokens, cur);
            if (cur < 0 || tokens[cur].Offset >= cursor) break;

            if (tokens[cur].TokenType == TSqlTokenType.Table)
            {
                var openParen = NextNonTrivia(tokens, cur);
                if (openParen >= 0 && tokens[openParen].TokenType == TSqlTokenType.LeftParenthesis && tableVars.Count < MaxLocalTables)
                {
                    var cols = ParseColumnDefinitionList(tokens, openParen, cursor, out var endIdx);
                    tableVars[varName] = new LocalTable(varName, true, cols);
                    i = endIdx;
                }
                break;
            }

            // Scalar variable (or user-defined table type variable): read type name + optional (precision/scale).
            var (typeText, afterTypeIdx, udtRef) = ReadTypeExpression(tokens, cur, cursor);
            if (scalarVars.Count < MaxLocalVariables)
                scalarVars[varName] = new LocalVariable(varName, typeText);
            if (udtRef is not null && tableVars.Count < MaxLocalTables)
                tableVars[varName] = new LocalTable(varName, true, [], TableTypeRef: udtRef);

            // Skip optional `= <default expr>` until comma at depth 0 or statement boundary.
            var scan = afterTypeIdx;
            var depth = 0;
            while (scan >= 0 && scan < tokens.Count && tokens[scan].Offset < cursor)
            {
                var t = tokens[scan].TokenType;
                if (IsTrivia(tokens[scan])) { scan++; continue; }
                if (t == TSqlTokenType.LeftParenthesis) depth++;
                else if (t == TSqlTokenType.RightParenthesis) depth = Math.Max(0, depth - 1);
                else if (depth == 0)
                {
                    if (t == TSqlTokenType.Comma) { i = NextNonTrivia(tokens, scan); goto NextVar; }
                    if (t is TSqlTokenType.Semicolon or TSqlTokenType.Go || StatementStarters.Contains(t))
                        return scan - 1;
                }
                scan++;
            }
            return Math.Max(declareIdx, scan - 1);
        NextVar:;
        }
        return declareIdx;
    }

    private static void ScanRoutineParameters(
        IList<TSqlParserToken> tokens,
        int kindIdx,
        int cursor,
        Dictionary<string, LocalTable> tableVars,
        Dictionary<string, LocalVariable> scalarVars)
    {
        var cur = NextNonTrivia(tokens, kindIdx);
        // Skip routine name (schema.name)
        while (cur >= 0 && tokens[cur].Offset < cursor && (IsQuotedOrPlainIdent(tokens[cur]) || tokens[cur].TokenType == TSqlTokenType.Dot))
            cur = NextNonTrivia(tokens, cur);
        if (cur < 0 || tokens[cur].Offset >= cursor) return;
        var inParens = tokens[cur].TokenType == TSqlTokenType.LeftParenthesis;
        var depth = inParens ? 1 : 0;
        if (inParens) cur = NextNonTrivia(tokens, cur);
        while (cur >= 0 && tokens[cur].Offset < cursor)
        {
            var t = tokens[cur].TokenType;
            if (t == TSqlTokenType.LeftParenthesis) { depth++; cur = NextNonTrivia(tokens, cur); continue; }
            if (t == TSqlTokenType.RightParenthesis)
            {
                depth--;
                cur = NextNonTrivia(tokens, cur);
                if (inParens && depth <= 0) break;
                continue;
            }
            if (depth == (inParens ? 1 : 0) && (t is TSqlTokenType.As or TSqlTokenType.Begin || IsContextKeyword(tokens[cur], "RETURNS"))) break;
            if (depth == (inParens ? 1 : 0) && t == TSqlTokenType.Variable)
            {
                var paramName = tokens[cur].Text;
                var typeStart = NextNonTrivia(tokens, cur);
                if (typeStart >= 0 && tokens[typeStart].TokenType == TSqlTokenType.As) typeStart = NextNonTrivia(tokens, typeStart);
                if (typeStart >= 0 && tokens[typeStart].Offset < cursor)
                {
                    var (typeText, afterIdx, udtRef) = ReadTypeExpression(tokens, typeStart, cursor);
                    if (scalarVars.Count < MaxLocalVariables) scalarVars[paramName] = new LocalVariable(paramName, typeText);
                    if (udtRef is not null && tableVars.Count < MaxLocalTables)
                        tableVars[paramName] = new LocalTable(paramName, true, [], TableTypeRef: udtRef);
                    // A type read to the end of the text (`CREATE PROCEDURE p @a AS IN|`) leaves nothing after it.
                    cur = afterIdx < tokens.Count ? afterIdx : -1;
                    continue;
                }
            }
            cur = NextNonTrivia(tokens, cur);
        }

        // Capture multi-statement table-valued function return variable: `RETURNS @out TABLE (...)`
        if (cur >= 0 && tokens[cur].Offset < cursor && IsContextKeyword(tokens[cur], "RETURNS"))
        {
            var retVarIdx = NextNonTrivia(tokens, cur);
            if (retVarIdx >= 0 && tokens[retVarIdx].Offset < cursor && tokens[retVarIdx].TokenType == TSqlTokenType.Variable)
            {
                var retVarName = tokens[retVarIdx].Text;
                var tableKw = NextNonTrivia(tokens, retVarIdx);
                if (tableKw >= 0 && tokens[tableKw].Offset < cursor && tokens[tableKw].TokenType == TSqlTokenType.Table)
                {
                    var openParen = NextNonTrivia(tokens, tableKw);
                    if (openParen >= 0 && tokens[openParen].Offset < cursor && tokens[openParen].TokenType == TSqlTokenType.LeftParenthesis && tableVars.Count < MaxLocalTables)
                    {
                        var cols = ParseColumnDefinitionList(tokens, openParen, cursor, out _);
                        tableVars[retVarName] = new LocalTable(retVarName, true, cols);
                    }
                }
            }
        }
    }

    private static (string? TypeText, int AfterIdx, TsqlObjectRef? UdtRef) ReadTypeExpression(IList<TSqlParserToken> tokens, int startIdx, int limitOffset)
    {
        if (startIdx < 0 || startIdx >= tokens.Count || tokens[startIdx].Offset >= limitOffset) return (null, startIdx, null);
        var first = tokens[startIdx];
        if (string.IsNullOrEmpty(first.Text)) return (null, startIdx + 1, null);
        var sb = new StringBuilder();
        var next = NextNonTrivia(tokens, startIdx);
        TsqlObjectRef? udt = null;

        // Schema-qualified type: dbo.MyTableType
        if (next >= 0 && tokens[next].TokenType == TSqlTokenType.Dot)
        {
            var typeNameIdx = NextNonTrivia(tokens, next);
            if (typeNameIdx >= 0 && tokens[typeNameIdx].Offset < limitOffset && IsQuotedOrPlainIdent(tokens[typeNameIdx]))
            {
                var schema = TsqlCatalog.Unquote(first.Text);
                var name = TsqlCatalog.Unquote(tokens[typeNameIdx].Text);
                sb.Append(schema).Append('.').Append(name);
                udt = new TsqlObjectRef(null, schema, name);
                next = NextNonTrivia(tokens, typeNameIdx);
                return (sb.ToString(), next < 0 ? tokens.Count : next, udt);
            }
        }

        sb.Append(TsqlCatalog.Unquote(first.Text));
        if (next >= 0 && tokens[next].Offset < limitOffset && tokens[next].TokenType == TSqlTokenType.LeftParenthesis)
        {
            sb.Append('(');
            var cur = next + 1;
            var depth = 1;
            while (cur < tokens.Count && tokens[cur].Offset < limitOffset && depth > 0)
            {
                var tok = tokens[cur];
                if (tok.TokenType == TSqlTokenType.LeftParenthesis) depth++;
                else if (tok.TokenType == TSqlTokenType.RightParenthesis) { depth--; if (depth == 0) { sb.Append(')'); cur++; break; } }
                if (!IsTrivia(tok)) sb.Append(tok.Text);
                cur++;
            }
            return (sb.ToString(), cur, udt);
        }
        return (sb.ToString(), next < 0 ? tokens.Count : next, udt);
    }

    private static List<LocalColumn> ParseColumnDefinitionList(IList<TSqlParserToken> tokens, int openParenIdx, int limitOffset, out int endIdx)
    {
        var columns = new List<LocalColumn>();
        var depth = 1;
        var cur = openParenIdx + 1;
        var expectColName = true;
        endIdx = openParenIdx;

        while (cur < tokens.Count && tokens[cur].Offset < limitOffset && depth > 0)
        {
            endIdx = cur;
            var tok = tokens[cur];
            if (IsTrivia(tok)) { cur++; continue; }
            if (tok.TokenType == TSqlTokenType.LeftParenthesis) { depth++; cur++; continue; }
            if (tok.TokenType == TSqlTokenType.RightParenthesis) { depth--; cur++; continue; }
            if (depth > 1) { cur++; continue; }
            if (tok.TokenType == TSqlTokenType.Comma) { expectColName = true; cur++; continue; }

            if (expectColName)
            {
                expectColName = false;
                // Table-level constraints inside CREATE TABLE: PRIMARY KEY, CONSTRAINT, UNIQUE, CHECK, FOREIGN KEY, INDEX
                if (tok.TokenType is TSqlTokenType.Constraint or TSqlTokenType.Primary or TSqlTokenType.Unique
                    or TSqlTokenType.Check or TSqlTokenType.Foreign or TSqlTokenType.Index)
                {
                    cur++;
                    continue;
                }
                if (IsQuotedOrPlainIdent(tok) || IsWordToken(tok))
                {
                    var colName = TsqlCatalog.Unquote(tok.Text);
                    var typeIdx = NextNonTrivia(tokens, cur);
                    string? typeText = null;
                    bool? nullable = null;
                    if (typeIdx >= 0 && tokens[typeIdx].Offset < limitOffset && tokens[typeIdx].TokenType != TSqlTokenType.As)
                    {
                        var (parsedType, afterType, _) = ReadTypeExpression(tokens, typeIdx, limitOffset);
                        typeText = parsedType;
                        // Peek for NOT NULL / NULL before comma or closing paren.
                        var scan = afterType;
                        var innerDepth = 0;
                        while (scan >= 0 && scan < tokens.Count && tokens[scan].Offset < limitOffset)
                        {
                            var st = tokens[scan].TokenType;
                            if (IsTrivia(tokens[scan])) { scan++; continue; }
                            if (st == TSqlTokenType.LeftParenthesis) innerDepth++;
                            else if (st == TSqlTokenType.RightParenthesis) { if (innerDepth == 0) break; innerDepth--; }
                            else if (innerDepth == 0 && st == TSqlTokenType.Comma) break;
                            else if (innerDepth == 0 && st == TSqlTokenType.Not)
                            {
                                var afterNot = NextNonTrivia(tokens, scan);
                                if (afterNot >= 0 && tokens[afterNot].TokenType == TSqlTokenType.Null) { nullable = false; break; }
                            }
                            else if (innerDepth == 0 && st == TSqlTokenType.Null) { nullable = true; break; }
                            scan++;
                        }
                        cur = Math.Max(cur + 1, afterType);
                    }
                    else
                    {
                        cur++;
                    }
                    if (!string.IsNullOrEmpty(colName) && columns.Count < 512)
                        columns.Add(new LocalColumn(colName, typeText, nullable));
                    continue;
                }
            }
            cur++;
        }
        return columns;
    }

    private sealed record StatementScopeResult(
        IReadOnlyList<TsqlSourceRef> Sources,
        IReadOnlyList<TsqlSourceRef> OuterSources,
        TsqlSourceRef? JoinRightSource,
        IReadOnlyList<TsqlSourceRef> JoinLeftSources,
        TsqlSourceRef? InsertTarget,
        TsqlSourceRef? DmlTarget,
        IReadOnlySet<string> OutputAliases,
        IReadOnlyList<TsqlCteInfo> Ctes,
        TsqlExecArguments? ExecArguments = null);

    private static async Task<StatementScopeResult> ParseStatementScopeAsync(
        string text,
        IList<TSqlParserToken> allTokens,
        int stmtFrom,
        int stmtTo,
        int replaceStart,
        int replaceEnd,
        int cursor,
        IReadOnlyDictionary<string, LocalTable> tempTables,
        IReadOnlyDictionary<string, LocalTable> tableVars,
        CancellationToken cancellationToken = default)
    {
        var stmtText = text[stmtFrom..stmtTo];
        var relStart = Math.Clamp(replaceStart - stmtFrom, 0, stmtText.Length);
        var relEnd = Math.Clamp(replaceEnd - stmtFrom, relStart, stmtText.Length);
        var relCursor = Math.Clamp(cursor - stmtFrom, 0, stmtText.Length);

        var parser = new TSql180Parser(initialQuotedIdentifiers: true);

        // Try direct parse first, then targeted cursor repairs for incomplete mid-typing SQL.
        foreach (var candidate in BuildParseCandidates(stmtText, relStart, relEnd, relCursor))
        {
            cancellationToken.ThrowIfCancellationRequested();
            var tokens = parser.GetTokenStream(new StringReader(candidate.Text), out var errors);
            if (errors.Count != 0 || !TsqlLanguageService.BoundedCompletionSyntax(tokens)) continue;
            var (fragment, parseErrors) = await RunOnParseThreadAsync(() =>
            {
                var parsed = parser.Parse(tokens, out var pe);
                return (parsed, pe);
            }, cancellationToken);
            if (parseErrors.Count == 0 && ExtractFromAst(fragment, candidate.Text, candidate.CaretOffset, tempTables, tableVars) is { } extracted)
                return extracted;
        }

        // Fast bounded token-stream fallback for heavily broken / mid-edit SQL.
        return ScanTokenScope(text, allTokens, stmtFrom, stmtTo, cursor, tempTables, tableVars, cancellationToken);
    }

    private static IEnumerable<(string Text, int CaretOffset)> BuildParseCandidates(string stmtText, int relStart, int relEnd, int relCursor)
    {
        // 1. As-is (works for hover and complete statements).
        yield return (stmtText, relCursor);

        // After a named EXEC argument ScriptDom requires a named assignment for every later
        // argument, even when the user has only typed the next '@'.
        if (relStart < stmtText.Length && stmtText[relStart] == '@'
            && stmtText.AsSpan(0, relStart).Contains("EXEC", StringComparison.OrdinalIgnoreCase))
            yield return (stmtText[..relStart] + "@" + CursorMarker + " = NULL" + stmtText[relEnd..], relStart);

        // 2. Replace current word/caret with marker identifier (works for `SELECT | FROM t`, `SELECT o.| FROM t o`, `SELECT hi| FROM t`).
        var withMarker = stmtText[..relStart] + "[" + CursorMarker + "]" + stmtText[relEnd..];
        yield return (withMarker, relStart);

        // 3. Trailing ON / WHERE / AND / OR repair: insert `[marker] = 1` + close open parens.
        var openParens = CountUnclosedParens(stmtText);
        var closeSuffix = openParens is > 0 and <= 8 ? new string(')', openParens) : "";
        var withPredicate = stmtText[..relStart] + "[" + CursorMarker + "] = 1" + stmtText[relEnd..] + closeSuffix;
        yield return (withPredicate, relStart);

        // 4. Trailing marker + close open parens (works for `WHERE EXISTS (SELECT | FROM dbo.B b`).
        if (closeSuffix.Length > 0)
            yield return (withMarker + closeSuffix, relStart);

        // 4b. Unfinished CTE header/body (`WITH C AS (SELECT o.| FROM dbo.Orders o)`): append trailing `SELECT 1`.
        if (stmtText.AsSpan().TrimStart().StartsWith("WITH", StringComparison.OrdinalIgnoreCase))
        {
            yield return (withMarker + closeSuffix + "\nSELECT 1", relStart);
            yield return (withPredicate + "\nSELECT 1", relStart);
        }

        // 5. Trailing incomplete `JOIN tbl alias ON |` where statement ends after ON or AND.
        var trimmedEnd = stmtText[..relStart].TrimEnd();
        if (trimmedEnd.EndsWith("ON", StringComparison.OrdinalIgnoreCase)
            || trimmedEnd.EndsWith("AND", StringComparison.OrdinalIgnoreCase)
            || trimmedEnd.EndsWith("OR", StringComparison.OrdinalIgnoreCase)
            || trimmedEnd.EndsWith("WHERE", StringComparison.OrdinalIgnoreCase))
        {
            var eqRepair = stmtText[..relStart] + " [" + CursorMarker + "] = 1 " + stmtText[relEnd..] + closeSuffix;
            yield return (eqRepair, relStart + 1);
        }

        // 6. Incomplete `SELECT * FROM dbo.Orders o JOIN dbo.Customers c |` (before ON): append `ON 1=1`.
        yield return (stmtText[..relStart] + " ON [" + CursorMarker + "] = 1 " + stmtText[relEnd..] + closeSuffix, relStart + 4);
    }

    private static int CountUnclosedParens(string sql)
    {
        var depth = 0;
        var inSingle = false;
        var inBracket = false;
        for (var i = 0; i < sql.Length; i++)
        {
            var c = sql[i];
            if (inSingle) { if (c == '\'') inSingle = false; continue; }
            if (inBracket) { if (c == ']') inBracket = false; continue; }
            if (c == '\'') { inSingle = true; continue; }
            if (c == '[') { inBracket = true; continue; }
            if (c == '(') depth++;
            else if (c == ')') depth = Math.Max(0, depth - 1);
        }
        return depth;
    }

    private static StatementScopeResult? ExtractFromAst(
        TSqlFragment fragment,
        string sql,
        int caretOffset,
        IReadOnlyDictionary<string, LocalTable> tempTables,
        IReadOnlyDictionary<string, LocalTable> tableVars)
    {
        var visitor = new ScopeAstVisitor(sql, caretOffset, tempTables, tableVars);
        fragment.Accept(visitor);
        if (visitor.Statement is null && visitor.CurrentSources.Count == 0 && visitor.Ctes.Count == 0)
            return null;
        return new StatementScopeResult(
            visitor.CurrentSources,
            visitor.OuterSources,
            visitor.JoinRightSource,
            visitor.JoinLeftSources,
            visitor.InsertTarget,
            visitor.DmlTarget,
            visitor.OutputAliases,
            visitor.Ctes,
            visitor.ExecArguments);
    }

    private static (List<LocalColumn> Columns, bool HasStar, List<TsqlSourceRef> StarSources) ExtractQueryProjection(
        QueryExpression? query,
        string sql,
        IReadOnlyDictionary<string, TsqlCteInfo> ctes,
        IReadOnlyDictionary<string, LocalTable> tempTables,
        IReadOnlyDictionary<string, LocalTable> tableVars,
        IList<Identifier>? explicitColumnNames = null)
    {
        if (explicitColumnNames is { Count: > 0 })
            return ([.. explicitColumnNames.Select(id => new LocalColumn(id.Value))], false, []);

        var spec = FirstQuerySpecification(query);
        if (spec is null) return ([], false, []);

        var fromSources = new List<TsqlSourceRef>();
        if (spec.FromClause is not null)
        {
            foreach (var tr in spec.FromClause.TableReferences)
                CollectTableSources(tr, sql, ctes, tempTables, tableVars, fromSources);
        }

        var cols = new List<LocalColumn>();
        var hasStar = false;
        var starSources = new List<TsqlSourceRef>();

        foreach (var element in spec.SelectElements)
        {
            switch (element)
            {
                case SelectStarExpression star:
                    hasStar = true;
                    if (star.Qualifier?.Identifiers is { Count: > 0 } q)
                    {
                        var qName = q[^1].Value;
                        var matched = fromSources.FirstOrDefault(s => string.Equals(s.ExposureName, qName, StringComparison.OrdinalIgnoreCase));
                        if (matched is not null) starSources.Add(matched);
                    }
                    else
                    {
                        starSources.AddRange(fromSources);
                    }
                    break;
                case SelectScalarExpression scalar:
                    var name = scalar.ColumnName?.Value;
                    if (string.IsNullOrEmpty(name) && scalar.Expression is ColumnReferenceExpression colRef && colRef.MultiPartIdentifier?.Identifiers is { Count: > 0 } ids)
                        name = ids[^1].Value;
                    if (!string.IsNullOrEmpty(name) && name != CursorMarker)
                        cols.Add(new LocalColumn(name));
                    break;
            }
        }
        return (cols, hasStar, starSources);
    }

    private static QuerySpecification? FirstQuerySpecification(QueryExpression? expr) => expr switch
    {
        QuerySpecification spec => spec,
        BinaryQueryExpression bin => FirstQuerySpecification(bin.FirstQueryExpression),
        QueryParenthesisExpression paren => FirstQuerySpecification(paren.QueryExpression),
        _ => null
    };

    private static void CollectTableSources(
        TableReference? tableRef,
        string sql,
        IReadOnlyDictionary<string, TsqlCteInfo> ctes,
        IReadOnlyDictionary<string, LocalTable> tempTables,
        IReadOnlyDictionary<string, LocalTable> tableVars,
        List<TsqlSourceRef> output)
    {
        if (tableRef is null) return;
        switch (tableRef)
        {
            case JoinTableReference join:
                CollectTableSources(join.FirstTableReference, sql, ctes, tempTables, tableVars, output);
                CollectTableSources(join.SecondTableReference, sql, ctes, tempTables, tableVars, output);
                break;
            case JoinParenthesisTableReference paren:
                CollectTableSources(paren.Join, sql, ctes, tempTables, tableVars, output);
                break;
            case NamedTableReference named:
                output.Add(BuildNamedSource(named.SchemaObject, named.Alias, sql, ctes, tempTables, tableVars));
                break;
            case VariableTableReference varTable:
                var varName = varTable.Variable.Name;
                var rawQ = varTable.Alias is { } va ? RawSlice(sql, va) : varName;
                var expName = varTable.Alias?.Value ?? varName;
                tableVars.TryGetValue(varName, out var tv);
                output.Add(new TsqlSourceRef(
                    expName, rawQ, varTable.Alias is not null, "tableVar",
                    ObjectRef: tv?.TableTypeRef,
                    InlineColumns: tv?.Columns));
                break;
            case QueryDerivedTable derived:
                var (dCols, dStar, dStarSources) = ExtractQueryProjection(derived.QueryExpression, sql, ctes, tempTables, tableVars, derived.Columns);
                var dAlias = derived.Alias?.Value ?? "";
                var dRaw = derived.Alias is { } da ? RawSlice(sql, da) : dAlias;
                output.Add(new TsqlSourceRef(dAlias, dRaw, derived.Alias is not null, "derived",
                    InlineColumns: dCols, HasStar: dStar, StarSources: dStarSources));
                break;
            case PivotedTableReference pivoted:
                var pInner = new List<TsqlSourceRef>();
                CollectTableSources(pivoted.TableReference, sql, ctes, tempTables, tableVars, pInner);
                var pCols = pivoted.InColumns.Select(id => new LocalColumn(id.Value)).ToList();
                var pExcluded = new List<string>();
                if (pivoted.PivotColumn?.MultiPartIdentifier?.Identifiers is { Count: > 0 } pColIds) pExcluded.Add(pColIds[^1].Value);
                foreach (var valCol in pivoted.ValueColumns)
                    if (valCol.MultiPartIdentifier?.Identifiers is { Count: > 0 } vIds) pExcluded.Add(vIds[^1].Value);
                var pAlias = pivoted.Alias?.Value ?? "";
                var pRaw = pivoted.Alias is { } pa ? RawSlice(sql, pa) : pAlias;
                output.Add(new TsqlSourceRef(pAlias, pRaw, pivoted.Alias is not null, "pivot",
                    InlineColumns: pCols, HasStar: true, StarSources: pInner, ExcludedColumns: pExcluded));
                break;
            case UnpivotedTableReference unpivoted:
                var uInner = new List<TsqlSourceRef>();
                CollectTableSources(unpivoted.TableReference, sql, ctes, tempTables, tableVars, uInner);
                var uCols = new List<LocalColumn>();
                if (unpivoted.ValueColumn is { Value: { Length: > 0 } uVal }) uCols.Add(new LocalColumn(uVal));
                if (unpivoted.PivotColumn is { Value: { Length: > 0 } uPiv }) uCols.Add(new LocalColumn(uPiv));
                var uExcluded = unpivoted.InColumns.Select(c => c.MultiPartIdentifier?.Identifiers.LastOrDefault()?.Value).OfType<string>().ToList();
                var uAlias = unpivoted.Alias?.Value ?? "";
                var uRaw = unpivoted.Alias is { } ua ? RawSlice(sql, ua) : uAlias;
                output.Add(new TsqlSourceRef(uAlias, uRaw, unpivoted.Alias is not null, "unpivot",
                    InlineColumns: uCols, HasStar: true, StarSources: uInner, ExcludedColumns: uExcluded));
                break;
            case SchemaObjectFunctionTableReference tvf:
                output.Add(BuildNamedSource(tvf.SchemaObject, tvf.Alias, sql, ctes, tempTables, tableVars));
                break;
            case OpenJsonTableReference openJson:
                var ojCols = openJson.SchemaDeclarationItems.Count > 0
                    ? openJson.SchemaDeclarationItems.Select(item => new LocalColumn(item.ColumnDefinition.ColumnIdentifier.Value, item.ColumnDefinition.DataType?.Name?.BaseIdentifier?.Value)).ToList()
                    : [new LocalColumn("key", "nvarchar(4000)"), new LocalColumn("value", "nvarchar(max)"), new LocalColumn("type", "tinyint")];
                var ojAlias = openJson.Alias?.Value ?? "OPENJSON";
                var ojRaw = openJson.Alias is { } oja ? RawSlice(sql, oja) : ojAlias;
                output.Add(new TsqlSourceRef(ojAlias, ojRaw, openJson.Alias is not null, "openjson", InlineColumns: ojCols));
                break;
            case TableReferenceWithAliasAndColumns other:
                var cols = other.Columns.Select(id => new LocalColumn(id.Value)).ToList();
                var oAlias = other.Alias?.Value ?? "";
                var oRaw = other.Alias is { } oa ? RawSlice(sql, oa) : oAlias;
                output.Add(new TsqlSourceRef(oAlias, oRaw, other.Alias is not null, "derived", InlineColumns: cols));
                break;
        }
    }

    private static TsqlSourceRef BuildNamedSource(
        SchemaObjectName objName,
        Identifier? alias,
        string sql,
        IReadOnlyDictionary<string, TsqlCteInfo> ctes,
        IReadOnlyDictionary<string, LocalTable> tempTables,
        IReadOnlyDictionary<string, LocalTable> tableVars)
    {
        var baseName = objName.BaseIdentifier?.Value ?? "";
        var schema = objName.SchemaIdentifier?.Value is { Length: > 0 } part ? part : null;
        var db = objName.DatabaseIdentifier?.Value;
        var hasAlias = alias is not null;
        var exposure = alias?.Value ?? baseName;
        var rawQ = alias is not null ? RawSlice(sql, alias) : (objName.BaseIdentifier is not null ? RawSlice(sql, objName.BaseIdentifier) : baseName);

        if (db is null && schema is null)
        {
            if (baseName.StartsWith('#') && tempTables.TryGetValue(baseName, out var temp))
                return new TsqlSourceRef(exposure, rawQ, hasAlias, "temp", InlineColumns: temp.Columns, HasStar: temp.SelectIntoStar, StarSources: temp.SelectIntoSources);
            if (ctes.TryGetValue(baseName, out var cte))
                return new TsqlSourceRef(exposure, rawQ, hasAlias, "cte", InlineColumns: cte.Columns, HasStar: cte.HasStar, StarSources: cte.StarSources);
            if (baseName.StartsWith('#'))
                return new TsqlSourceRef(exposure, rawQ, hasAlias, "temp", InlineColumns: []);
        }

        return new TsqlSourceRef(exposure, rawQ, hasAlias, "table", ObjectRef: new TsqlObjectRef(db, schema, baseName));
    }

    private static string RawSlice(string sql, TSqlFragment fragment)
    {
        if (fragment.StartOffset >= 0 && fragment.FragmentLength > 0 && fragment.StartOffset + fragment.FragmentLength <= sql.Length)
            return sql.Substring(fragment.StartOffset, fragment.FragmentLength);
        return fragment is Identifier id ? id.Value : "";
    }

    private sealed class ScopeAstVisitor(
        string sql,
        int caretOffset,
        IReadOnlyDictionary<string, LocalTable> tempTables,
        IReadOnlyDictionary<string, LocalTable> tableVars) : TSqlFragmentVisitor
    {
        private sealed record ScopeFrame(QuerySpecification? Query, IReadOnlyList<TsqlSourceRef> Sources, bool IsDerivedBoundary, bool IsApply);

        private readonly Dictionary<string, TsqlCteInfo> visibleCtes = new(StringComparer.OrdinalIgnoreCase);
        private readonly List<TsqlCteInfo> cteOrder = [];
        private readonly List<ScopeFrame> stack = [];
        private readonly Dictionary<QueryDerivedTable, IReadOnlyList<TsqlSourceRef>> lateralMap = [];
        private bool foundCaret;

        public TSqlStatement? Statement { get; private set; }
        public TsqlExecArguments? ExecArguments { get; private set; }
        public List<TsqlSourceRef> CurrentSources { get; private set; } = [];
        public List<TsqlSourceRef> OuterSources { get; private set; } = [];
        public TsqlSourceRef? JoinRightSource { get; private set; }
        public List<TsqlSourceRef> JoinLeftSources { get; private set; } = [];
        public TsqlSourceRef? InsertTarget { get; private set; }
        public TsqlSourceRef? DmlTarget { get; private set; }
        public HashSet<string> OutputAliases { get; private set; } = new(StringComparer.Ordinal);
        public IReadOnlyList<TsqlCteInfo> Ctes => cteOrder;

        private bool Contains(TSqlFragment? node) =>
            node is not null && node.StartOffset >= 0 && node.StartOffset <= caretOffset && caretOffset <= node.StartOffset + node.FragmentLength;

        public override void Visit(TSqlStatement node)
        {
            if (Contains(node)) Statement = node;
        }

        public override void ExplicitVisit(ExecuteStatement node)
        {
            if (!Contains(node)) return;
            Statement = node;
            if (node.ExecuteSpecification is not { LinkedServer: null, ExecutableEntity: ExecutableProcedureReference
                { ProcedureReference.ProcedureReference: { Number: null, Name: { } name }, Parameters: var parameters } }
                || name.Identifiers.Count is < 1 or > 3) return;
            // The variable at the start of an argument can be a parameter name. A variable after '=' is its value.
            var current = parameters.FirstOrDefault(p => Contains(p.Variable ?? (TSqlFragment)p.ParameterValue));
            if (current is null) return;
            var named = parameters.Where(p => p != current && p.Variable is not null).Select(p => p.Variable.Name).ToArray();
            var positional = parameters.TakeWhile(p => p != current).Count(p => p.Variable is null);
            var schema = name.SchemaIdentifier?.Value is { Length: > 0 } part ? part : null;
            ExecArguments = new(new(name.DatabaseIdentifier?.Value, schema, name.BaseIdentifier.Value), named, positional);
        }

        public override void ExplicitVisit(WithCtesAndXmlNamespaces node)
        {
            foreach (var cte in node.CommonTableExpressions)
            {
                // Inside a CTE's body, only prior CTEs are visible for sources.
                if (Contains(cte))
                {
                    cte.Accept(this);
                }
                var (cols, hasStar, starSources) = ExtractQueryProjection(cte.QueryExpression, sql, visibleCtes, tempTables, tableVars, cte.Columns);
                var info = new TsqlCteInfo(cte.ExpressionName.Value, cols, hasStar, starSources);
                visibleCtes[info.Name] = info;
                cteOrder.Add(info);
            }
        }

        public override void ExplicitVisit(SelectStatement node)
        {
            node.WithCtesAndXmlNamespaces?.Accept(this);
            node.QueryExpression?.Accept(this);
        }

        public override void ExplicitVisit(InsertStatement node)
        {
            node.WithCtesAndXmlNamespaces?.Accept(this);
            if (node.InsertSpecification is { } spec)
            {
                var target = ResolveDmlTarget(spec.Target, null);
                if (Contains(spec)) { DmlTarget = target; InsertTarget = target; }
                spec.InsertSource?.Accept(this);
                spec.OutputClause?.Accept(this);
            }
        }

        public override void ExplicitVisit(UpdateStatement node)
        {
            node.WithCtesAndXmlNamespaces?.Accept(this);
            if (node.UpdateSpecification is { } spec && Contains(spec))
            {
                var sources = new List<TsqlSourceRef>();
                if (spec.FromClause is not null)
                    foreach (var tr in spec.FromClause.TableReferences)
                        CollectTableSources(tr, sql, visibleCtes, tempTables, tableVars, sources);
                var target = ResolveDmlTarget(spec.Target, sources);
                DmlTarget = target;
                if (target is not null && !sources.Any(s => string.Equals(s.ExposureName, target.ExposureName, StringComparison.OrdinalIgnoreCase)))
                    sources.Insert(0, target);
                stack.Add(new ScopeFrame(null, sources, false, false));
                CaptureScopes();
                base.ExplicitVisit(spec);
                stack.RemoveAt(stack.Count - 1);
            }
        }

        public override void ExplicitVisit(DeleteStatement node)
        {
            node.WithCtesAndXmlNamespaces?.Accept(this);
            if (node.DeleteSpecification is { } spec && Contains(spec))
            {
                var sources = new List<TsqlSourceRef>();
                if (spec.FromClause is not null)
                    foreach (var tr in spec.FromClause.TableReferences)
                        CollectTableSources(tr, sql, visibleCtes, tempTables, tableVars, sources);
                var target = ResolveDmlTarget(spec.Target, sources);
                DmlTarget = target;
                if (target is not null && !sources.Any(s => string.Equals(s.ExposureName, target.ExposureName, StringComparison.OrdinalIgnoreCase)))
                    sources.Insert(0, target);
                stack.Add(new ScopeFrame(null, sources, false, false));
                CaptureScopes();
                base.ExplicitVisit(spec);
                stack.RemoveAt(stack.Count - 1);
            }
        }

        public override void ExplicitVisit(MergeStatement node)
        {
            node.WithCtesAndXmlNamespaces?.Accept(this);
            if (node.MergeSpecification is { } spec && Contains(spec))
            {
                var sources = new List<TsqlSourceRef>();
                if (spec.Target is NamedTableReference targetNamed)
                {
                    var t = BuildNamedSource(targetNamed.SchemaObject, spec.TableAlias ?? targetNamed.Alias, sql, visibleCtes, tempTables, tableVars);
                    DmlTarget = t;
                    sources.Add(t);
                }
                CollectTableSources(spec.TableReference, sql, visibleCtes, tempTables, tableVars, sources);
                stack.Add(new ScopeFrame(null, sources, false, false));
                CaptureScopes();
                base.ExplicitVisit(spec);
                stack.RemoveAt(stack.Count - 1);
            }
        }

        private TsqlSourceRef? ResolveDmlTarget(TableReference? target, IReadOnlyList<TsqlSourceRef>? fromSources)
        {
            if (target is NamedTableReference named)
            {
                // UPDATE o SET ... FROM dbo.Orders o -> `o` resolves to the FROM alias.
                if (named.SchemaObject is { SchemaIdentifier: null, DatabaseIdentifier: null } && fromSources is not null)
                {
                    var match = fromSources.FirstOrDefault(s => string.Equals(s.ExposureName, named.SchemaObject.BaseIdentifier.Value, StringComparison.OrdinalIgnoreCase));
                    if (match is not null) return match;
                }
                return BuildNamedSource(named.SchemaObject, named.Alias, sql, visibleCtes, tempTables, tableVars);
            }
            if (target is VariableTableReference vt)
            {
                tableVars.TryGetValue(vt.Variable.Name, out var tv);
                return new TsqlSourceRef(vt.Alias?.Value ?? vt.Variable.Name, vt.Variable.Name, vt.Alias is not null, "tableVar",
                    ObjectRef: tv?.TableTypeRef, InlineColumns: tv?.Columns);
            }
            return null;
        }

        public override void ExplicitVisit(QuerySpecification node)
        {
            var sources = new List<TsqlSourceRef>();
            if (node.FromClause is not null)
                foreach (var tr in node.FromClause.TableReferences)
                    CollectTableSources(tr, sql, visibleCtes, tempTables, tableVars, sources);

            stack.Add(new ScopeFrame(node, sources, false, false));
            if (Contains(node))
            {
                CaptureScopes();
                if (node.OrderByClause is not null && Contains(node.OrderByClause))
                {
                    OutputAliases = node.SelectElements
                        .OfType<SelectScalarExpression>()
                        .Select(e => e.ColumnName?.Value)
                        .OfType<string>()
                        .Where(name => name != CursorMarker)
                        .GroupBy(name => name, StringComparer.OrdinalIgnoreCase)
                        .Where(g => g.Count() == 1)
                        .Select(g => g.First())
                        .ToHashSet(StringComparer.Ordinal);
                }
            }
            base.ExplicitVisit(node);
            stack.RemoveAt(stack.Count - 1);
        }

        public override void ExplicitVisit(QualifiedJoin node)
        {
            if (Contains(node.SearchCondition))
            {
                var left = new List<TsqlSourceRef>();
                CollectTableSources(node.FirstTableReference, sql, visibleCtes, tempTables, tableVars, left);
                var right = new List<TsqlSourceRef>();
                CollectTableSources(node.SecondTableReference, sql, visibleCtes, tempTables, tableVars, right);
                if (right.Count == 1 && left.Count > 0)
                {
                    JoinRightSource = right[0];
                    JoinLeftSources = left;
                }
            }
            base.ExplicitVisit(node);
        }

        public override void ExplicitVisit(UnqualifiedJoin node)
        {
            if (node.UnqualifiedJoinType is UnqualifiedJoinType.CrossApply or UnqualifiedJoinType.OuterApply
                && node.SecondTableReference is QueryDerivedTable lateral)
            {
                var leftSources = new List<TsqlSourceRef>();
                CollectTableSources(node.FirstTableReference, sql, visibleCtes, tempTables, tableVars, leftSources);
                lateralMap[lateral] = leftSources;
                try { base.ExplicitVisit(node); }
                finally { lateralMap.Remove(lateral); }
                return;
            }
            base.ExplicitVisit(node);
        }

        public override void ExplicitVisit(QueryDerivedTable node)
        {
            var isApply = lateralMap.TryGetValue(node, out var lateralSources);
            // Derived table skips its immediate enclosing query's sibling sources while retaining higher outer correlations;
            // CROSS/OUTER APPLY additionally sees its left lateral sources!
            stack.Add(new ScopeFrame(null, isApply ? lateralSources! : [], IsDerivedBoundary: true, IsApply: isApply));
            base.ExplicitVisit(node);
            stack.RemoveAt(stack.Count - 1);
        }

        public override void ExplicitVisit(ColumnReferenceExpression node)
        {
            if (!foundCaret && node.MultiPartIdentifier?.Identifiers is { Count: >= 1 } ids
                && ids.Any(id => id.Value == CursorMarker))
            {
                foundCaret = true;
                CaptureScopes();
            }
            base.ExplicitVisit(node);
        }

        private void CaptureScopes()
        {
            var inner = new List<TsqlSourceRef>();
            var outer = new List<TsqlSourceRef>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            var skipImmediateEnclosing = false;
            var isFirstQuery = true;

            for (var i = stack.Count - 1; i >= 0; i--)
            {
                var frame = stack[i];
                if (frame.IsDerivedBoundary)
                {
                    if (frame.IsApply)
                    {
                        AddDistinctSources(frame.Sources, isFirstQuery ? inner : outer, seen, markOuter: !isFirstQuery);
                        isFirstQuery = false;
                    }
                    skipImmediateEnclosing = true;
                    continue;
                }
                if (skipImmediateEnclosing)
                {
                    skipImmediateEnclosing = false;
                    continue;
                }
                AddDistinctSources(frame.Sources, isFirstQuery ? inner : outer, seen, markOuter: !isFirstQuery);
                isFirstQuery = false;
            }

            CurrentSources = inner;
            OuterSources = outer;
        }

        private static void AddDistinctSources(IReadOnlyList<TsqlSourceRef> sources, List<TsqlSourceRef> target, HashSet<string> seen, bool markOuter)
        {
            // Exclude duplicate ambiguous correlation names at the same query level (matching SqlCompletionChecks).
            foreach (var group in sources.GroupBy(s => s.ExposureName, StringComparer.Ordinal))
            {
                if (string.IsNullOrEmpty(group.Key)) continue;
                if (!seen.Add(group.Key)) continue;
                if (group.Count() != 1) continue;
                var src = group.Single();
                target.Add(markOuter ? src with { IsOuter = true } : src);
            }
        }
    }

    /// <summary>Fast bounded token-stream fallback when AST parsing cannot parse a heavily broken statement.</summary>
    private static StatementScopeResult ScanTokenScope(
        string text,
        IList<TSqlParserToken> tokens,
        int stmtFrom,
        int stmtTo,
        int cursor,
        IReadOnlyDictionary<string, LocalTable> tempTables,
        IReadOnlyDictionary<string, LocalTable> tableVars,
        CancellationToken cancellationToken = default)
    {
        var sources = new List<TsqlSourceRef>();
        var ctes = new Dictionary<string, TsqlCteInfo>(StringComparer.OrdinalIgnoreCase);
        var cteList = new List<TsqlCteInfo>();
        TsqlSourceRef? dmlTarget = null;
        TsqlSourceRef? insertTarget = null;

        int i = 0;
        while (i < tokens.Count && tokens[i].Offset < stmtFrom) i++;

        // Scan leading WITH cte1 AS (...), cte2 AS (...)
        var scanLimit = stmtTo;
        var firstIdx = i;
        while (firstIdx < tokens.Count && tokens[firstIdx].Offset < stmtTo && IsTrivia(tokens[firstIdx])) firstIdx++;
        if (firstIdx < tokens.Count && tokens[firstIdx].Offset < stmtTo && tokens[firstIdx].TokenType == TSqlTokenType.With)
        {
            var cur = NextNonTrivia(tokens, firstIdx);
            while (cur >= 0 && tokens[cur].Offset < stmtTo && IsQuotedOrPlainIdent(tokens[cur]))
            {
                var cteName = TsqlCatalog.Unquote(tokens[cur].Text);
                var afterName = NextNonTrivia(tokens, cur);
                var cteCols = new List<LocalColumn>();
                if (afterName >= 0 && tokens[afterName].TokenType == TSqlTokenType.LeftParenthesis)
                {
                    // Explicit CTE column list: WITH c (a, b) AS (...)
                    var p = afterName + 1;
                    while (p < tokens.Count && tokens[p].Offset < stmtTo && tokens[p].TokenType != TSqlTokenType.RightParenthesis)
                    {
                        if (IsQuotedOrPlainIdent(tokens[p])) cteCols.Add(new LocalColumn(TsqlCatalog.Unquote(tokens[p].Text)));
                        p++;
                    }
                    afterName = NextNonTrivia(tokens, p);
                }
                if (afterName >= 0 && tokens[afterName].TokenType == TSqlTokenType.As)
                {
                    var openBody = NextNonTrivia(tokens, afterName);
                    if (openBody >= 0 && tokens[openBody].TokenType == TSqlTokenType.LeftParenthesis)
                    {
                        var depth = 1;
                        var p = openBody + 1;
                        while (p < tokens.Count && tokens[p].Offset < stmtTo && depth > 0)
                        {
                            if (tokens[p].TokenType == TSqlTokenType.LeftParenthesis) depth++;
                            else if (tokens[p].TokenType == TSqlTokenType.RightParenthesis) depth--;
                            p++;
                        }
                        var bodyEndOffset = depth == 0 && p > 0 ? tokens[p - 1].Offset : stmtTo;
                        // If the caret is inside this CTE's body, scan INSIDE the CTE body instead of skipping past it!
                        if (cursor > tokens[openBody].Offset && cursor <= bodyEndOffset)
                        {
                            i = openBody + 1;
                            scanLimit = bodyEndOffset;
                            break;
                        }
                        var info = new TsqlCteInfo(cteName, cteCols, false, []);
                        ctes[cteName] = info;
                        cteList.Add(info);
                        var afterBody = NextNonTrivia(tokens, p - 1);
                        if (afterBody >= 0 && tokens[afterBody].TokenType == TSqlTokenType.Comma)
                        {
                            cur = NextNonTrivia(tokens, afterBody);
                            continue;
                        }
                        i = Math.Max(i, p);
                        break;
                    }
                }
                break;
            }
        }

        // Scan FROM / JOIN / UPDATE / DELETE / INSERT / INTO / MERGE table references at paren depth 0.
        var parenDepth = 0;
        for (; i < tokens.Count && tokens[i].Offset < scanLimit; i++)
        {
            if ((i & 255) == 0) cancellationToken.ThrowIfCancellationRequested();
            var tok = tokens[i];
            if (IsTrivia(tok)) continue;
            if (tok.TokenType == TSqlTokenType.LeftParenthesis) { parenDepth++; continue; }
            if (tok.TokenType == TSqlTokenType.RightParenthesis) { parenDepth = Math.Max(0, parenDepth - 1); continue; }
            if (parenDepth > 0) continue;

            if (tok.TokenType is TSqlTokenType.From or TSqlTokenType.Join or TSqlTokenType.Update or TSqlTokenType.Delete or TSqlTokenType.Insert or TSqlTokenType.Into or TSqlTokenType.Merge || IsContextKeyword(tok, "USING"))
            {
                var next = NextNonTrivia(tokens, i);
                if (next < 0 || tokens[next].Offset >= scanLimit) continue;
                if ((tok.TokenType is TSqlTokenType.Merge or TSqlTokenType.Insert) && tokens[next].TokenType == TSqlTokenType.Into)
                {
                    next = NextNonTrivia(tokens, next);
                    if (next < 0 || tokens[next].Offset >= scanLimit) continue;
                }
                else if (tok.TokenType == TSqlTokenType.Delete && tokens[next].TokenType == TSqlTokenType.From)
                {
                    next = NextNonTrivia(tokens, next);
                    if (next < 0 || tokens[next].Offset >= scanLimit) continue;
                }
                var src = ReadTokenTableRef(text, tokens, next, scanLimit, ctes, tempTables, tableVars, out var afterRef);
                if (src is not null)
                {
                    if (tok.TokenType is TSqlTokenType.Into or TSqlTokenType.Insert) insertTarget ??= src;
                    if (tok.TokenType is TSqlTokenType.Update or TSqlTokenType.Delete or TSqlTokenType.Merge or TSqlTokenType.Into or TSqlTokenType.Insert) dmlTarget ??= src;
                    if (tok.TokenType is not (TSqlTokenType.Into or TSqlTokenType.Insert)) sources.Add(src);
                    i = Math.Max(i, afterRef - 1);
                }
            }
        }

        // Deduplicate by exposure name (excluding duplicates).
        var clean = new List<TsqlSourceRef>();
        foreach (var g in sources.GroupBy(s => s.ExposureName, StringComparer.Ordinal))
            if (!string.IsNullOrEmpty(g.Key) && g.Count() == 1) clean.Add(g.Single());

        return new StatementScopeResult(clean, [], null, [], insertTarget, dmlTarget, new HashSet<string>(StringComparer.Ordinal), cteList);
    }

    private static TsqlSourceRef? ReadTokenTableRef(
        string text,
        IList<TSqlParserToken> tokens,
        int startIdx,
        int limitOffset,
        IReadOnlyDictionary<string, TsqlCteInfo> ctes,
        IReadOnlyDictionary<string, LocalTable> tempTables,
        IReadOnlyDictionary<string, LocalTable> tableVars,
        out int afterIdx)
    {
        afterIdx = startIdx;
        var tok = tokens[startIdx];
        if (tok.TokenType == TSqlTokenType.Variable)
        {
            var varName = tok.Text;
            var (alias, rawAlias, next) = ReadOptionalAlias(tokens, startIdx, limitOffset);
            afterIdx = next;
            tableVars.TryGetValue(varName, out var tv);
            return new TsqlSourceRef(alias ?? varName, rawAlias ?? varName, alias is not null, "tableVar",
                ObjectRef: tv?.TableTypeRef, InlineColumns: tv?.Columns);
        }
        if (!IsQuotedOrPlainIdent(tok)) return null;

        var parts = new List<(string Unquoted, string Raw)> { (TsqlCatalog.Unquote(tok.Text), tok.Text) };
        var cur = startIdx;
        while (parts.Count < 3)
        {
            var dot = NextNonTrivia(tokens, cur);
            if (dot < 0 || tokens[dot].Offset >= limitOffset || tokens[dot].TokenType != TSqlTokenType.Dot) break;
            var seg = NextNonTrivia(tokens, dot);
            if (seg < 0 || tokens[seg].Offset >= limitOffset) break;
            if (tokens[seg].TokenType == TSqlTokenType.Dot)
            {
                parts.Add(("", ""));
                var afterSecondDot = NextNonTrivia(tokens, seg);
                if (afterSecondDot >= 0 && tokens[afterSecondDot].Offset < limitOffset && IsQuotedOrPlainIdent(tokens[afterSecondDot]))
                {
                    parts.Add((TsqlCatalog.Unquote(tokens[afterSecondDot].Text), tokens[afterSecondDot].Text));
                    cur = afterSecondDot;
                }
                break;
            }
            if (!IsQuotedOrPlainIdent(tokens[seg])) break;
            parts.Add((TsqlCatalog.Unquote(tokens[seg].Text), tokens[seg].Text));
            cur = seg;
        }

        string? db = null, schema = null;
        var basePart = parts[^1];
        if (parts.Count == 2) schema = parts[0].Unquoted;
        else if (parts.Count == 3) { db = parts[0].Unquoted; schema = string.IsNullOrEmpty(parts[1].Unquoted) ? null : parts[1].Unquoted; }

        var (optAlias, optRawAlias, nextAfter) = ReadOptionalAlias(tokens, cur, limitOffset);
        afterIdx = nextAfter;

        var exposure = optAlias ?? basePart.Unquoted;
        var rawQ = optRawAlias ?? basePart.Raw;
        if (db is null && schema is null)
        {
            if (basePart.Unquoted.StartsWith('#') && tempTables.TryGetValue(basePart.Unquoted, out var temp))
                return new TsqlSourceRef(exposure, rawQ, optAlias is not null, "temp", InlineColumns: temp.Columns, HasStar: temp.SelectIntoStar, StarSources: temp.SelectIntoSources);
            if (ctes.TryGetValue(basePart.Unquoted, out var cte))
                return new TsqlSourceRef(exposure, rawQ, optAlias is not null, "cte", InlineColumns: cte.Columns, HasStar: cte.HasStar, StarSources: cte.StarSources);
        }
        return new TsqlSourceRef(exposure, rawQ, optAlias is not null, "table", ObjectRef: new TsqlObjectRef(db, schema, basePart.Unquoted));
    }

    private static (string? Alias, string? RawAlias, int AfterIdx) ReadOptionalAlias(IList<TSqlParserToken> tokens, int lastNameIdx, int limitOffset)
    {
        var next = NextNonTrivia(tokens, lastNameIdx);
        if (next < 0 || tokens[next].Offset >= limitOffset) return (null, null, lastNameIdx + 1);
        if (tokens[next].TokenType == TSqlTokenType.As)
        {
            var aliasIdx = NextNonTrivia(tokens, next);
            if (aliasIdx >= 0 && tokens[aliasIdx].Offset < limitOffset && IsQuotedOrPlainIdent(tokens[aliasIdx]))
                return (TsqlCatalog.Unquote(tokens[aliasIdx].Text), tokens[aliasIdx].Text, aliasIdx + 1);
            return (null, null, next + 1);
        }
        if (IsQuotedOrPlainIdent(tokens[next]) && !TsqlCatalog.ReservedKeywords.Contains(tokens[next].Text)
            && !string.Equals(tokens[next].Text, "APPLY", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(tokens[next].Text, "OUTER", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(tokens[next].Text, "INNER", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(tokens[next].Text, "LEFT", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(tokens[next].Text, "RIGHT", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(tokens[next].Text, "FULL", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(tokens[next].Text, "CROSS", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(tokens[next].Text, "JOIN", StringComparison.OrdinalIgnoreCase))
        {
            return (TsqlCatalog.Unquote(tokens[next].Text), tokens[next].Text, next + 1);
        }
        return (null, null, next);
    }

    private static (TsqlSiteKind Site, TsqlObjectHint Hint, List<string> QualifierParts, bool MemberIsObject, TsqlSourceRef? InsertTarget, bool InOrderBy, bool InOutput)
        ClassifySite(
            string text,
            IList<TSqlParserToken> tokens,
            int stmtFrom,
            int stmtTo,
            int replaceStart,
            string typed,
            bool quoted,
            int beforeWordIdx,
            StatementScopeResult stmtScope)
    {
        var qualifiers = new List<string>();
        var inOrderBy = IsInOrderByClause(tokens, beforeWordIdx, stmtFrom);
        var inOutput = IsInOutputClause(tokens, beforeWordIdx, stmtFrom);

        // 1. System global `@@...`
        if (!quoted && typed.StartsWith("@@", StringComparison.Ordinal))
            return (TsqlSiteKind.SystemGlobal, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);

        // 2. Member after `.` (`o.`, `dbo.`, `db.dbo.`, `db..`)
        if (beforeWordIdx >= 0 && tokens[beforeWordIdx].TokenType == TSqlTokenType.Dot)
        {
            var cur = beforeWordIdx;
            var isObj = false;
            while (cur >= 0 && tokens[cur].TokenType == TSqlTokenType.Dot && qualifiers.Count < 3)
            {
                var prev = PrevNonTrivia(tokens, cur);
                if (prev < 0) break;
                if (tokens[prev].TokenType == TSqlTokenType.Dot)
                {
                    // `db..` (empty schema)
                    qualifiers.Insert(0, "");
                    cur = prev;
                    continue;
                }
                if (IsQuotedOrPlainIdent(tokens[prev]) || tokens[prev].TokenType == TSqlTokenType.Variable)
                {
                    qualifiers.Insert(0, TsqlCatalog.Unquote(tokens[prev].Text));
                    cur = PrevNonTrivia(tokens, prev);
                }
                else break;
            }
            if (qualifiers.Count > 0)
            {
                if (IsTypePositionBefore(tokens, cur, stmtFrom))
                    return (TsqlSiteKind.Member, TsqlObjectHint.DataType, qualifiers, true, null, inOrderBy, inOutput);
                if (SchemaObjectHint(tokens, cur, stmtFrom) is { } objectHint)
                    return (TsqlSiteKind.Member, objectHint, qualifiers, true, null, inOrderBy, inOutput);
                if (DdlName(tokens, cur, stmtFrom))
                    return (TsqlSiteKind.None, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);
                isObj = IsObjectPositionBefore(tokens, cur, stmtFrom);
                var hint = cur >= 0 && tokens[cur].TokenType is TSqlTokenType.Exec or TSqlTokenType.Execute
                    ? TsqlObjectHint.Procedure : TsqlObjectHint.TableOrView;
                return (TsqlSiteKind.Member, hint, qualifiers, isObj, null, inOrderBy, inOutput);
            }
        }

        // 3. Single `@` local variable (unless in object position like `FROM @t`, where @table vars belong)
        if (!quoted && typed.StartsWith('@'))
        {
            if (IsObjectPositionBefore(tokens, beforeWordIdx, stmtFrom))
                return (TsqlSiteKind.Object, TsqlObjectHint.TableOrView, qualifiers, false, null, inOrderBy, inOutput);
            return (TsqlSiteKind.LocalVariable, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);
        }

        // 4. Statement start (empty or right after `;` / `GO` / `BEGIN` / `ELSE`)
        if (beforeWordIdx < 0 || tokens[beforeWordIdx].Offset < stmtFrom
            || tokens[beforeWordIdx].TokenType is TSqlTokenType.Semicolon or TSqlTokenType.Go or TSqlTokenType.Begin
            || (tokens[beforeWordIdx].TokenType == TSqlTokenType.Else && !InOpenCase(tokens, beforeWordIdx, stmtFrom))
            || IsModuleBodyAs(tokens, beforeWordIdx, stmtFrom))
            return (TsqlSiteKind.StatementStart, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);

        var prevTok = tokens[beforeWordIdx];

        // 5. USE <db>
        if (prevTok.TokenType == TSqlTokenType.Use)
            return (TsqlSiteKind.UseDatabase, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);

        // 6. CAST(x AS |) / TRY_CAST / PARSE / TRY_PARSE / CONVERT(|, x) / TRY_CONVERT(|, x) / DECLARE @x |
        if (IsTypePositionBefore(tokens, beforeWordIdx, stmtFrom))
            return (TsqlSiteKind.CastType, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);

        // 7. DATEADD(|, ...) / DATEDIFF / DATEDIFF_BIG / DATENAME / DATEPART / DATETRUNC
        if (prevTok.TokenType == TSqlTokenType.LeftParenthesis)
        {
            var fnIdx = PrevNonTrivia(tokens, beforeWordIdx);
            if (fnIdx >= 0 && TsqlCatalog.DatePartFunctions.Contains(tokens[fnIdx].Text))
                return (TsqlSiteKind.DatePart, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);
        }

        // 8. INSERT INTO tbl (|) column list
        if (IsInsideInsertColumnList(tokens, beforeWordIdx, stmtFrom))
            return (TsqlSiteKind.InsertColumnList, TsqlObjectHint.Any, qualifiers, false, stmtScope.InsertTarget, inOrderBy, inOutput);

        if (SchemaObjectHint(tokens, beforeWordIdx, stmtFrom) is { } ddlHint)
            return (TsqlSiteKind.Object, ddlHint, qualifiers, false, null, inOrderBy, inOutput);

        // 9. Where only a few keywords can go (a foreign key's ON DELETE, a trigger's events, OFFSET's ROWS, SELECT after UNION...);
        // JOIN ... ON | (or ON ... AND | / OR |)
        if (SiteKeywordsAt(tokens, beforeWordIdx, stmtFrom, WordStartsLine(text, tokens, beforeWordIdx, replaceStart)) is not null)
            return (TsqlSiteKind.Keywords, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);
        // A cursor's `FETCH ... FROM c INTO @a, @b`: no table source, so the steps below for a FROM clause do not apply.
        if (StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Fetch) || StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Revoke))
            return (TsqlSiteKind.Expression, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);
        // A permission's `GRANT SELECT ON |` is no join's ON.
        if (IsInJoinOnCondition(tokens, beforeWordIdx, stmtFrom) && !StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Grant)
            && !StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Deny))
            return (TsqlSiteKind.JoinCondition, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);

        // 10. Object position (FROM, JOIN, INTO, UPDATE, MERGE, USING, EXEC, comma in FROM, etc.)
        if (IsObjectPositionBefore(tokens, beforeWordIdx, stmtFrom))
        {
            var hint = prevTok.TokenType is TSqlTokenType.Exec or TSqlTokenType.Execute
                ? TsqlObjectHint.Procedure
                : prevTok.TokenType is TSqlTokenType.Join or TSqlTokenType.Comma || IsWord(tokens, beforeWordIdx, "APPLY")
                    || prevTok.TokenType == TSqlTokenType.From && !DeleteTargetFrom(tokens, beforeWordIdx, stmtFrom)
                    ? TsqlObjectHint.TableSource : TsqlObjectHint.TableOrView;
            return (TsqlSiteKind.Object, hint, qualifiers, false, null, inOrderBy, inOutput);
        }

        // 11. Immediately after a FROM/JOIN table (or its alias): clause continuations (WHERE, JOIN, ON, AS, GROUP BY, ORDER BY)
        if (IsAfterFromTable(tokens, beforeWordIdx, stmtFrom))
            return (TsqlSiteKind.AfterFromTable, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);

        // 12. After a column's type in a table's definition: NULL, NOT NULL, DEFAULT, PRIMARY KEY and the other column options;
        // after a MERGE's THEN, its action
        var options = ColumnOptionsAt(tokens, beforeWordIdx, stmtFrom);
        if (options != TsqlSiteKind.None)
            return (options, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);
        if (IsMergeActionSite(tokens, beforeWordIdx, stmtFrom))
            return (TsqlSiteKind.MergeAction, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);

        if (DdlName(tokens, beforeWordIdx, stmtFrom))
            return (TsqlSiteKind.Keywords, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);
        // 13. Expression site (SELECT, WHERE, HAVING, GROUP BY, ORDER BY, SET, OUTPUT, etc.)
        return (TsqlSiteKind.Expression, TsqlObjectHint.Any, qualifiers, false, null, inOrderBy, inOutput);
    }

    private static bool IsTypePositionBefore(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        if (prevIdx < 0) return false;
        var prev = tokens[prevIdx];
        // CONVERT(|, ...) or TRY_CONVERT(|, ...)
        if (prev.TokenType == TSqlTokenType.LeftParenthesis)
        {
            var fn = PrevNonTrivia(tokens, prevIdx);
            if (fn >= 0 && (string.Equals(tokens[fn].Text, "CONVERT", StringComparison.OrdinalIgnoreCase)
                || string.Equals(tokens[fn].Text, "TRY_CONVERT", StringComparison.OrdinalIgnoreCase)))
                return true;
        }
        // CAST(... AS |), TRY_CAST(... AS |), PARSE(... AS |), TRY_PARSE(... AS |), DECLARE @a AS |, DECLARE @a INT, @b AS |
        if (prev.TokenType == TSqlTokenType.As)
        {
            var beforeAs = PrevNonTrivia(tokens, prevIdx);
            if (beforeAs >= 0 && tokens[beforeAs].TokenType == TSqlTokenType.Variable
                && (IsDeclareVariableAt(tokens, beforeAs) || IsRoutineParameterAt(tokens, beforeAs, stmtFrom)))
                return true;
            var depth = 0;
            for (var i = prevIdx - 1; i >= 0; i--)
            {
                var t = tokens[i].TokenType;
                if (IsTrivia(tokens[i])) continue;
                if (t == TSqlTokenType.RightParenthesis) depth++;
                else if (t == TSqlTokenType.LeftParenthesis)
                {
                    if (depth == 0)
                    {
                        var fn = PrevNonTrivia(tokens, i);
                        return fn >= 0 && (string.Equals(tokens[fn].Text, "CAST", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(tokens[fn].Text, "TRY_CAST", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(tokens[fn].Text, "PARSE", StringComparison.OrdinalIgnoreCase)
                            || string.Equals(tokens[fn].Text, "TRY_PARSE", StringComparison.OrdinalIgnoreCase));
                    }
                    depth--;
                }
            }
        }
        // DECLARE @x | or DECLARE @a INT, @b |; a routine's parameter: CREATE PROCEDURE dbo.p @a |, CREATE FUNCTION dbo.f(@a |;
        // a function's returned table: RETURNS @t |
        if (prev.TokenType == TSqlTokenType.Variable && (IsDeclareVariableAt(tokens, prevIdx) || IsRoutineParameterAt(tokens, prevIdx, stmtFrom)
            || ReturnsVariableAt(tokens, prevIdx, stmtFrom)))
            return true;
        // RETURNS | in a function's header, after its parameter list (a table named Returns is no header)
        if (string.Equals(prev.Text, "RETURNS", StringComparison.OrdinalIgnoreCase) && ClosesRoutineParameters(tokens, PrevNonTrivia(tokens, prevIdx), stmtFrom))
            return true;
        // A column's type: CREATE TABLE t (a |, DECLARE @t TABLE (a INT, b |, ALTER TABLE t ADD c |, ALTER TABLE t ALTER COLUMN c |
        if (IsQuotedOrPlainIdent(prev))
        {
            var beforeName = PrevNonTrivia(tokens, prevIdx);
            if (beforeName < 0 || tokens[beforeName].Offset < stmtFrom) return false;
            if (IsColumnDefinition(tokens, beforeName, stmtFrom)) return true;
            if (tokens[beforeName].TokenType == TSqlTokenType.Column)
            {
                var alter = PrevNonTrivia(tokens, beforeName);
                return alter >= 0 && tokens[alter].TokenType == TSqlTokenType.Alter;
            }
        }
        return false;
    }

    private static bool IsDeclareVariableAt(IList<TSqlParserToken> tokens, int varIdx)
    {
        var beforeVar = PrevNonTrivia(tokens, varIdx);
        if (beforeVar < 0) return false;
        if (tokens[beforeVar].TokenType == TSqlTokenType.Declare) return true;
        if (tokens[beforeVar].TokenType != TSqlTokenType.Comma) return false;
        // Walk back at paren depth 0 to check whether the comma belongs to a DECLARE statement.
        var depth = 0;
        for (var i = beforeVar - 1; i >= 0; i--)
        {
            var t = tokens[i].TokenType;
            if (IsTrivia(tokens[i])) continue;
            if (t == TSqlTokenType.RightParenthesis) depth++;
            else if (t == TSqlTokenType.LeftParenthesis)
            {
                if (depth == 0) return false;
                depth--;
            }
            else if (depth == 0)
            {
                if (t == TSqlTokenType.Declare) return true;
                if (t is TSqlTokenType.Semicolon or TSqlTokenType.Go || StatementStarters.Contains(t))
                    return false;
            }
        }
        return false;
    }

    // DELETE [TOP (...) [PERCENT]] FROM names the writable target. A later FROM introduces ordinary sources.
    private static bool DeleteTargetFrom(IList<TSqlParserToken> tokens, int from, int stmtFrom)
    {
        var i = PrevNonTrivia(tokens, from);
        if (IsWord(tokens, i, "PERCENT")) i = PrevNonTrivia(tokens, i);
        if (IsWord(tokens, i, ")"))
        {
            var top = PrevNonTrivia(tokens, MatchingOpenParen(tokens, i, stmtFrom));
            if (!IsWord(tokens, top, "TOP")) return false;
            i = PrevNonTrivia(tokens, top);
        }
        return IsWord(tokens, i, "DELETE") && tokens[i].Offset >= stmtFrom;
    }

    // A new or unsupported object name after a DDL verb is never a scalar function call.
    private static bool DdlName(IList<TSqlParserToken> tokens, int at, int stmtFrom)
    {
        if (at < 0 || tokens[at].Offset < stmtFrom) return false;
        var command = PrevNonTrivia(tokens, at);
        if (command < 0 || tokens[command].Offset < stmtFrom) return false;
        if (tokens[command].TokenType != TSqlTokenType.Drop)
            return tokens[command].TokenType is TSqlTokenType.Create or TSqlTokenType.Alter;

        // The lexical statement bounds can split at DROP in ALTER COLUMN c DROP ROWGUIDCOL.
        // The attribute ends the column change and takes no object name.
        var name = PrevNonTrivia(tokens, command);
        if (name < 0 || !IsQuotedOrPlainIdent(tokens[name])) return true;
        var column = PrevNonTrivia(tokens, name);
        return !(IsWord(tokens, column, "COLUMN") && IsWord(tokens, PrevNonTrivia(tokens, column), "ALTER"));
    }

    // Only statements naming an existing object. CREATE on its own still takes a new name.
    private static TsqlObjectHint? SchemaObjectHint(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        if (prevIdx < 0 || tokens[prevIdx].Offset < stmtFrom) return null;
        var kind = tokens[prevIdx].TokenType;
        var before = PrevNonTrivia(tokens, prevIdx);
        if (IsWord(tokens, prevIdx, "REFERENCES") && !StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Grant)
            && !StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Deny) && !StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Revoke)
            || IsWord(tokens, prevIdx, "IDENTITY_INSERT") && IsWord(tokens, before, "SET"))
            return TsqlObjectHint.TableDdl;
        if (IsWord(tokens, prevIdx, "STATISTICS") && IsWord(tokens, before, "UPDATE"))
            return TsqlObjectHint.TableOrViewDdl;
        if (kind == TSqlTokenType.For)
        {
            if (IsWord(tokens, before, "VALUE") && IsWord(tokens, PrevNonTrivia(tokens, before), "NEXT")) return TsqlObjectHint.Sequence;
            var head = StatementFirst(tokens, stmtFrom);
            if (IsWord(tokens, head, "CREATE") && IsWord(tokens, NextNonTrivia(tokens, head), "SYNONYM")) return TsqlObjectHint.SynonymBase;
        }
        if (IsWord(tokens, prevIdx, "TRANSFER") && StatementFirst(tokens, stmtFrom) is var alter && IsWord(tokens, alter, "ALTER")
            && IsWord(tokens, NextNonTrivia(tokens, alter), "SCHEMA")) return TsqlObjectHint.Any;
        if (kind == TSqlTokenType.Comma)
        {
            var drop = StatementFirst(tokens, stmtFrom);
            if (drop < 0 || tokens[drop].TokenType != TSqlTokenType.Drop) return null;
            prevIdx = NextNonTrivia(tokens, drop);
            if (prevIdx < 0) return null;
            kind = tokens[prevIdx].TokenType;
        }
        if (kind is TSqlTokenType.On or TSqlTokenType.DoubleColon)
        {
            if (kind == TSqlTokenType.On && OnNamesTable(tokens, prevIdx, stmtFrom)) return TsqlObjectHint.TableOrViewDdl;
            if (AuthorizationOn(tokens, prevIdx, stmtFrom)
                || kind == TSqlTokenType.DoubleColon && IsWord(tokens, before, "OBJECT") && AuthorizationOn(tokens, PrevNonTrivia(tokens, before), stmtFrom))
                return TsqlObjectHint.Any;
            var first = StatementFirst(tokens, stmtFrom);
            if (first < 0 || tokens[first].TokenType is not (TSqlTokenType.Grant or TSqlTokenType.Deny or TSqlTokenType.Revoke)) return null;
            var on = prevIdx;
            var hint = TsqlObjectHint.Grantable;
            if (kind == TSqlTokenType.DoubleColon)
            {
                var name = PrevNonTrivia(tokens, prevIdx);
                if (name <= first) return null;
                if (IsWord(tokens, name, "TYPE")) hint = TsqlObjectHint.DataType;
                else if (!IsWord(tokens, name, "OBJECT")) return null;
                on = PrevNonTrivia(tokens, name);
                if (on <= first || tokens[on].TokenType != TSqlTokenType.On) return null;
            }
            for (var i = PrevNonTrivia(tokens, on); i > first; i = PrevNonTrivia(tokens, i))
                if (tokens[i].TokenType is TSqlTokenType.On or TSqlTokenType.From or TSqlTokenType.To) return null;
            return hint;
        }
        if (kind == TSqlTokenType.Exists)
        {
            var ifIndex = PrevNonTrivia(tokens, prevIdx);
            if (ifIndex < 0 || tokens[ifIndex].TokenType != TSqlTokenType.If) return null;
            prevIdx = PrevNonTrivia(tokens, ifIndex);
            if (prevIdx < 0) return null;
            kind = tokens[prevIdx].TokenType;
        }
        var command = PrevNonTrivia(tokens, prevIdx);
        if (command < 0 || tokens[command].Offset < stmtFrom) return null;
        if (kind == TSqlTokenType.Trigger && (IsWord(tokens, command, "ENABLE") || IsWord(tokens, command, "DISABLE"))
            && command == StatementFirst(tokens, stmtFrom)) return TsqlObjectHint.Trigger;
        if (kind == TSqlTokenType.Table && tokens[command].TokenType == TSqlTokenType.Truncate) return TsqlObjectHint.TableDdl;
        if (tokens[command].TokenType is not (TSqlTokenType.Drop or TSqlTokenType.Alter)) return null;
        if (IsWord(tokens, prevIdx, "SEQUENCE")) return TsqlObjectHint.Sequence;
        if (IsWord(tokens, prevIdx, "TYPE")) return TsqlObjectHint.DataType;
        if (IsWord(tokens, prevIdx, "SYNONYM")) return TsqlObjectHint.Synonym;
        return kind switch
        {
            TSqlTokenType.Table => TsqlObjectHint.TableDdl,
            TSqlTokenType.View => TsqlObjectHint.View,
            TSqlTokenType.Function => TsqlObjectHint.Function,
            TSqlTokenType.Trigger => TsqlObjectHint.Trigger,
            TSqlTokenType.Procedure or TSqlTokenType.Proc => TsqlObjectHint.ProcedureDdl,
            _ => null
        };
    }

    private static bool IsObjectPositionBefore(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        if (prevIdx < 0 || tokens[prevIdx].Offset < stmtFrom) return false;
        var t = tokens[prevIdx].TokenType;
        if (t is TSqlTokenType.From or TSqlTokenType.Join or TSqlTokenType.Into or TSqlTokenType.Insert
            or TSqlTokenType.Update or TSqlTokenType.Delete or TSqlTokenType.Merge or TSqlTokenType.Exec or TSqlTokenType.Execute
            || IsContextKeyword(tokens[prevIdx], "USING"))
            return true;
        if (t == TSqlTokenType.Table)
        {
            var beforeTable = PrevNonTrivia(tokens, prevIdx);
            if (beforeTable >= 0 && tokens[beforeTable].TokenType is TSqlTokenType.Truncate or TSqlTokenType.Alter or TSqlTokenType.Drop)
                return true;
        }
        if (string.Equals(tokens[prevIdx].Text, "APPLY", StringComparison.OrdinalIgnoreCase))
            return true;
        // Comma directly in a FROM clause: `FROM dbo.Orders o, |`
        if (t == TSqlTokenType.Comma)
        {
            var clause = ActiveClauseKeyword(tokens, prevIdx, stmtFrom);
            return clause is TSqlTokenType.From or TSqlTokenType.Join;
        }
        return false;
    }

    private static bool IsAfterFromTable(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        if (prevIdx < 0 || tokens[prevIdx].Offset < stmtFrom) return false;
        var prev = tokens[prevIdx];
        // Must follow an identifier, variable, or `)` (derived table) inside a FROM/JOIN clause.
        if (!IsQuotedOrPlainIdent(prev) && prev.TokenType != TSqlTokenType.Variable && prev.TokenType != TSqlTokenType.RightParenthesis)
            return false;
        if (TsqlCatalog.ReservedKeywords.Contains(prev.Text)) return false;
        var clause = ActiveClauseKeyword(tokens, prevIdx, stmtFrom);
        return clause is TSqlTokenType.From or TSqlTokenType.Join;
    }

    /// <summary>
    /// The keywords that can follow where a new name may be written, or null where none goes: a source's alias
    /// (`FROM dbo.Orders o`, `JOIN (...) d`, `MERGE dbo.Target t`, `USING src s`), an alias after `AS`, a select item's alias
    /// without `AS` (`SELECT COUNT(*) cnt`), a declared variable, a CTE's name or a table definition's column. The renderer
    /// decides from them, as the word grows, whether Enter keeps the word rather than accepting a suggestion (suggest-enter.ts):
    /// the site does not change while the word grows, so a list made for it can be reused.
    /// </summary>
    internal static IReadOnlyList<string>? NameFollowersAt(IList<TSqlParserToken> tokens, TsqlSiteKind site, int prevIdx, int stmtFrom)
    {
        if (prevIdx < 0 || tokens[prevIdx].Offset < stmtFrom || site is TsqlSiteKind.None or TsqlSiteKind.Member) return null;
        var prev = tokens[prevIdx];
        if (site == TsqlSiteKind.LocalVariable)
            return prev.TokenType == TSqlTokenType.Declare
                || (prev.TokenType == TSqlTokenType.Comma && IsTopLevel(tokens, prevIdx, stmtFrom) && StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Declare)) ? [] : null;
        // WITH XMLNAMESPACES can only open the list.
        if (IsCteName(tokens, prevIdx, stmtFrom)) return prev.TokenType == TSqlTokenType.With ? CteFollowers : [];
        if (IsColumnDefinition(tokens, prevIdx, stmtFrom))
        {
            // OPENJSON's WITH list holds only columns; a table's may also hold constraints and indexes.
            var open = prev.TokenType == TSqlTokenType.LeftParenthesis ? prevIdx : prev.TokenType == TSqlTokenType.Comma ? InnermostOpenParen(tokens, prevIdx, stmtFrom) : -1;
            return open >= 0 && IsOpenJsonWithList(tokens, open, stmtFrom) ? [] : ColumnFollowers;
        }
        var clause = ActiveClauseKeyword(tokens, prevIdx, stmtFrom);
        var mergeSource = site == TsqlSiteKind.Expression && InMergeSource(tokens, prevIdx, stmtFrom);
        if (prev.TokenType == TSqlTokenType.As)
            return site == TsqlSiteKind.Expression && (clause is TSqlTokenType.Select or TSqlTokenType.From or TSqlTokenType.Join || mergeSource) ? [] : null;
        if (site == TsqlSiteKind.AfterFromTable || mergeSource) return IsSourceAliasSite(tokens, prevIdx, stmtFrom) ? SourceFollowers : null;
        return site == TsqlSiteKind.Expression && clause == TSqlTokenType.Select && IsSelectItemEnd(tokens, prevIdx, stmtFrom) ? SelectItemFollowers : null;
    }

    /// <summary>Words that can follow a source: typing the start of one there is not taken for an alias (`FROM dbo.Orders wh`).</summary>
    private static readonly string[] SourceFollowers =
        ["WHERE", "GROUP", "HAVING", "ORDER", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "OUTER", "JOIN", "ON", "AS", "WITH", "PIVOT",
         "UNPIVOT", "TABLESAMPLE", "FOR", "OPTION", "UNION", "EXCEPT", "INTERSECT", "USING", "OUTPUT", "WINDOW"];
    /// <summary>Common words that can follow a select item: typing the start of one there is not taken for an alias (`SELECT a, b FR`).</summary>
    private static readonly string[] SelectItemFollowers =
        ["FROM", "INTO", "WHERE", "GROUP", "HAVING", "ORDER", "UNION", "OPTION", "FOR", "AS", "OVER", "END", "ELSE"];
    private static readonly string[] CteFollowers = ["XMLNAMESPACES"];
    private static readonly string[] ColumnFollowers = ["CONSTRAINT", "PRIMARY", "UNIQUE", "INDEX", "CHECK", "FOREIGN", "PERIOD"];

    /// <summary>`prev` ends a source with no alias yet: the word after it is that alias or the next clause's keyword.</summary>
    private static bool IsSourceAliasSite(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        var prev = tokens[prevIdx];
        if (prev.TokenType == TSqlTokenType.RightParenthesis)
        {
            // A derived table, a function's call or OPENJSON(...) WITH (...) takes an alias; a table hint (`WITH (NOLOCK)`) follows the alias.
            var open = MatchingOpenParen(tokens, prevIdx, stmtFrom);
            if (open < 0) return false;
            var beforeOpen = PrevNonTrivia(tokens, open);
            if (beforeOpen < 0 || tokens[beforeOpen].TokenType != TSqlTokenType.With) return true;
            var beforeWith = PrevNonTrivia(tokens, beforeOpen);
            return beforeWith >= 0 && tokens[beforeWith].TokenType == TSqlTokenType.RightParenthesis;
        }
        if (!IsQuotedOrPlainIdent(prev) && prev.TokenType != TSqlTokenType.Variable) return false;
        // `prev` is the source's name unless something that names a source comes before it (`Orders o |`, `AS o |`, `(...) d |`).
        var before = PrevNonTrivia(tokens, prevIdx);
        if (before < 0 || tokens[before].Offset < stmtFrom) return true;
        var t = tokens[before];
        var names = (IsQuotedOrPlainIdent(t) && !IsContextKeyword(t, "USING") && !IsContextKeyword(t, "MERGE"))
            || t.TokenType is TSqlTokenType.Variable or TSqlTokenType.RightParenthesis or TSqlTokenType.As;
        return !names;
    }

    /// <summary>`prev` ends a select item that has no alias yet (`SELECT o.Total |`, `SELECT COUNT(*) |`, `SELECT 1 |`).</summary>
    private static bool IsSelectItemEnd(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        var prev = tokens[prevIdx];
        var before = PrevNonTrivia(tokens, prevIdx);
        var beforeType = before >= 0 && tokens[before].Offset >= stmtFrom ? tokens[before].TokenType : TSqlTokenType.None;
        if (IsQuotedOrPlainIdent(prev) || prev.TokenType == TSqlTokenType.Variable)
        {
            // After `x AS a`, `x a`, `COUNT(*) a` or `TOP 5 WITH TIES`, `prev` is no expression's end; after TOP's argument
            // (`TOP 10 name`, `TOP (10) name`, `TOP 5 PERCENT WITH TIES name`) it is the first item.
            if (before >= 0 && !EndsTopArgument(tokens, before, stmtFrom) && (IsQuotedOrPlainIdent(tokens[before]) || IsLiteral(beforeType)
                || beforeType is TSqlTokenType.Variable or TSqlTokenType.RightParenthesis or TSqlTokenType.As or TSqlTokenType.With)) return false;
        }
        else if (prev.TokenType == TSqlTokenType.RightParenthesis)
        {
            var open = MatchingOpenParen(tokens, prevIdx, stmtFrom);
            var beforeOpen = open < 0 ? -1 : PrevNonTrivia(tokens, open);
            if (open < 0 || (beforeOpen >= 0 && tokens[beforeOpen].TokenType == TSqlTokenType.Top)) return false;
        }
        else if (prev.TokenType == TSqlTokenType.End) { /* `CASE ... END |`: the CASE scan below counts this END */ }
        else if ((!IsLiteral(prev.TokenType) && prev.TokenType != TSqlTokenType.Null && !IsNiladicValue(prev.TokenType)) || beforeType == TSqlTokenType.Top) return false;
        // Inside a CASE expression the next word is WHEN, THEN, ELSE or END.
        var depth = 0;
        var ends = 0;
        for (var i = prevIdx; i >= 0 && tokens[i].Offset >= stmtFrom; i--)
        {
            var t = tokens[i].TokenType;
            if (t == TSqlTokenType.RightParenthesis) depth++;
            else if (t == TSqlTokenType.LeftParenthesis) { if (depth-- == 0) return false; }
            else if (depth > 0) continue;
            else if (t == TSqlTokenType.End) ends++;
            else if (t == TSqlTokenType.Case && ends-- == 0) return false;
            else if (t == TSqlTokenType.Select) return true;
        }
        return false;
    }

    /// <summary>`idx` ends a SELECT's TOP clause: `TOP 10`, `TOP (10)`, with an optional PERCENT and WITH TIES.</summary>
    private static bool EndsTopArgument(IList<TSqlParserToken> tokens, int idx, int stmtFrom)
    {
        if (string.Equals(tokens[idx].Text, "TIES", StringComparison.OrdinalIgnoreCase))
        {
            var with = PrevNonTrivia(tokens, idx);
            if (with < 0 || tokens[with].Offset < stmtFrom || tokens[with].TokenType != TSqlTokenType.With) return false;
            idx = PrevNonTrivia(tokens, with);
        }
        if (idx >= 0 && tokens[idx].Offset >= stmtFrom && string.Equals(tokens[idx].Text, "PERCENT", StringComparison.OrdinalIgnoreCase)) idx = PrevNonTrivia(tokens, idx);
        if (idx < 0 || tokens[idx].Offset < stmtFrom) return false;
        var argument = tokens[idx].TokenType == TSqlTokenType.RightParenthesis ? MatchingOpenParen(tokens, idx, stmtFrom)
            : IsLiteral(tokens[idx].TokenType) ? idx : -1;
        var top = argument < 0 ? -1 : PrevNonTrivia(tokens, argument);
        return top >= 0 && tokens[top].Offset >= stmtFrom && tokens[top].TokenType == TSqlTokenType.Top;
    }

    private static bool IsLiteral(TSqlTokenType type) =>
        type is TSqlTokenType.Integer or TSqlTokenType.Numeric or TSqlTokenType.Real or TSqlTokenType.Money
            or TSqlTokenType.AsciiStringLiteral or TSqlTokenType.UnicodeStringLiteral or TSqlTokenType.HexLiteral;

    /// <summary>Reserved words that are whole values a select item can end with (`SELECT CURRENT_USER cu`, `SELECT $ROWGUID g`).</summary>
    private static bool IsNiladicValue(TSqlTokenType type) =>
        type is TSqlTokenType.CurrentTimestamp or TSqlTokenType.CurrentUser or TSqlTokenType.SessionUser or TSqlTokenType.SystemUser
            or TSqlTokenType.User or TSqlTokenType.PseudoColumn;

    /// <summary>The caret is in a MERGE's target or USING source, before its ON.</summary>
    private static bool InMergeSource(IList<TSqlParserToken> tokens, int fromIdx, int stmtFrom)
    {
        var depth = 0;
        for (var i = fromIdx; i >= 0 && tokens[i].Offset >= stmtFrom; i--)
        {
            var tok = tokens[i];
            if (IsTrivia(tok)) continue;
            var t = tok.TokenType;
            if (t == TSqlTokenType.RightParenthesis) { depth++; continue; }
            if (t == TSqlTokenType.LeftParenthesis) { if (depth-- == 0) return false; continue; }
            if (depth > 0) continue;
            if (t == TSqlTokenType.Merge || IsContextKeyword(tok, "MERGE") || IsContextKeyword(tok, "USING")) return true;
            if (t is TSqlTokenType.Select or TSqlTokenType.From or TSqlTokenType.Join or TSqlTokenType.On or TSqlTokenType.Where
                or TSqlTokenType.Group or TSqlTokenType.Having or TSqlTokenType.Order or TSqlTokenType.Set or TSqlTokenType.Values
                || IsContextKeyword(tok, "WHEN")) return false;
        }
        return false;
    }

    /// <summary>A CTE's name: `WITH |` opening the statement, or `, |` after a CTE before the statement's own query.</summary>
    private static bool IsCteName(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        var first = StatementFirst(tokens, stmtFrom);
        if (first < 0 || tokens[first].TokenType != TSqlTokenType.With) return false;
        if (prevIdx == first) return true;
        if (tokens[prevIdx].TokenType != TSqlTokenType.Comma || !IsTopLevel(tokens, prevIdx, stmtFrom)) return false;
        var before = PrevNonTrivia(tokens, prevIdx);
        if (before < 0 || tokens[before].TokenType != TSqlTokenType.RightParenthesis) return false;
        var depth = 0;
        for (var i = prevIdx; i > first; i--)
        {
            var t = tokens[i].TokenType;
            if (t == TSqlTokenType.RightParenthesis) depth++;
            else if (t == TSqlTokenType.LeftParenthesis) depth--;
            else if (depth == 0 && t is TSqlTokenType.Select or TSqlTokenType.Insert or TSqlTokenType.Update or TSqlTokenType.Delete or TSqlTokenType.Merge) return false;
        }
        return true;
    }

    /// <summary>
    /// A column's name in a table's definition: `CREATE TABLE t (|`, `DECLARE @t TABLE (a INT, |`, `ALTER TABLE t ADD |`,
    /// `ALTER TABLE t ADD a INT, |`, `OPENJSON(@j) WITH (a INT, |`.
    /// </summary>
    private static bool IsColumnDefinition(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        var prev = tokens[prevIdx].TokenType;
        if (prev == TSqlTokenType.Add) return IsAlterTableAdd(tokens, prevIdx, stmtFrom);
        int open;
        if (prev == TSqlTokenType.LeftParenthesis) open = prevIdx;
        else if (prev == TSqlTokenType.Comma) open = InnermostOpenParen(tokens, prevIdx, stmtFrom);
        else return false;
        if (open < 0)
        {
            // A top-level comma in ALTER TABLE t ADD a INT, b INT.
            for (var i = PrevNonTrivia(tokens, prevIdx); i >= 0 && tokens[i].Offset >= stmtFrom; i = PrevNonTrivia(tokens, i))
            {
                if (tokens[i].TokenType == TSqlTokenType.RightParenthesis) { i = MatchingOpenParen(tokens, i, stmtFrom); if (i < 0) return false; continue; }
                if (tokens[i].TokenType == TSqlTokenType.Add) return IsAlterTableAdd(tokens, i, stmtFrom);
            }
            return false;
        }
        if (IsOpenJsonWithList(tokens, open, stmtFrom)) return true;
        var at = PrevNonTrivia(tokens, open);
        while (at >= 0 && tokens[at].Offset >= stmtFrom && (IsQuotedOrPlainIdent(tokens[at]) || tokens[at].TokenType is TSqlTokenType.Dot or TSqlTokenType.Variable))
            at = PrevNonTrivia(tokens, at);
        return at >= 0 && tokens[at].Offset >= stmtFrom && tokens[at].TokenType == TSqlTokenType.Table;
    }

    /// <summary>
    /// `prevIdx` ends a column's type, or a NULL or NOT NULL after it, in a table's definition: `CREATE TABLE t (a INT |`,
    /// `(a DECIMAL(18, 2) NOT NULL |`, `ALTER TABLE t ADD a INT |`, `ALTER TABLE t ALTER COLUMN a INT |`. OPENJSON's WITH list
    /// takes a path there instead.
    /// </summary>
    private static TsqlSiteKind ColumnOptionsAt(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        bool Within(int i) => i >= 0 && tokens[i].Offset >= stmtFrom;
        if (!Within(prevIdx)) return TsqlSiteKind.None;
        // A word that needs what follows it: an operator, a clause's start, or the first word of a two-word option.
        var prevType = tokens[prevIdx].TokenType;
        // A key's `ON DELETE SET DEFAULT` is a finished action, not a DEFAULT awaiting its value.
        var setDefault = prevType == TSqlTokenType.Default && PrevNonTrivia(tokens, prevIdx) is var set && Within(set) && tokens[set].TokenType == TSqlTokenType.Set;
        if (setDefault) prevType = TSqlTokenType.Null;
        if (prevType is TSqlTokenType.Comma or TSqlTokenType.LeftParenthesis or TSqlTokenType.Default or TSqlTokenType.Check
            or TSqlTokenType.As or TSqlTokenType.Collate or TSqlTokenType.References or TSqlTokenType.Constraint or TSqlTokenType.With
            or TSqlTokenType.EqualsSign or TSqlTokenType.Plus or TSqlTokenType.Minus or TSqlTokenType.Star or TSqlTokenType.Divide
            or TSqlTokenType.Dot or TSqlTokenType.Primary or TSqlTokenType.Foreign or TSqlTokenType.For or TSqlTokenType.Add
            || IsContextKeyword(tokens[prevIdx], "MASKED") || IsContextKeyword(tokens[prevIdx], "GENERATED") || IsContextKeyword(tokens[prevIdx], "ENCRYPTED"))
            return TsqlSiteKind.None;
        // Walk back over the column's definition to what opens it: its list's `(` or comma, ADD, or ALTER COLUMN.
        var at = prevIdx;
        while (Within(at))
        {
            var type = tokens[at].TokenType;
            if (type == TSqlTokenType.RightParenthesis) { at = MatchingOpenParen(tokens, at, stmtFrom); if (at < 0) return TsqlSiteKind.None; }
            else if (type is TSqlTokenType.LeftParenthesis or TSqlTokenType.Comma or TSqlTokenType.Add or TSqlTokenType.Column) break;
            else if (type is TSqlTokenType.Semicolon) return TsqlSiteKind.None;
            at = PrevNonTrivia(tokens, at);
        }
        if (!Within(at)) return TsqlSiteKind.None;
        // The definition starts with the column's name, then its type (dotted for a user type) or AS for a computed column.
        var name = NextNonTrivia(tokens, at);
        if (name < 0 || name >= prevIdx || !IsQuotedOrPlainIdent(tokens[name])) return TsqlSiteKind.None;
        var typeAt = NextNonTrivia(tokens, name);
        if (typeAt < 0 || typeAt > prevIdx || !(IsQuotedOrPlainIdent(tokens[typeAt]) || tokens[typeAt].TokenType == TSqlTokenType.As)) return TsqlSiteKind.None;
        if (tokens[at].TokenType == TSqlTokenType.Column)
        {
            var alter = PrevNonTrivia(tokens, at);
            return Within(alter) && tokens[alter].TokenType == TSqlTokenType.Alter ? TsqlSiteKind.AlterColumnOptions : TsqlSiteKind.None;
        }
        if (!IsColumnDefinition(tokens, at, stmtFrom)) return TsqlSiteKind.None;
        var open = tokens[at].TokenType == TSqlTokenType.LeftParenthesis ? at
            : tokens[at].TokenType == TSqlTokenType.Comma ? InnermostOpenParen(tokens, at, stmtFrom) : -1;
        return open >= 0 && IsOpenJsonWithList(tokens, open, stmtFrom) ? TsqlSiteKind.None : TsqlSiteKind.ColumnOptions;
    }

    /// <summary>`closeIdx` closes a function's parameter list: `CREATE FUNCTION dbo.f(@a INT)`.</summary>
    private static bool ClosesRoutineParameters(IList<TSqlParserToken> tokens, int closeIdx, int stmtFrom)
    {
        if (closeIdx < 0 || tokens[closeIdx].Offset < stmtFrom || tokens[closeIdx].TokenType != TSqlTokenType.RightParenthesis) return false;
        var open = MatchingOpenParen(tokens, closeIdx, stmtFrom);
        var at = open < 0 ? -1 : PrevNonTrivia(tokens, open);
        while (at >= 0 && tokens[at].Offset >= stmtFrom && (IsQuotedOrPlainIdent(tokens[at]) || tokens[at].TokenType == TSqlTokenType.Dot)) at = PrevNonTrivia(tokens, at);
        return at >= 0 && tokens[at].Offset >= stmtFrom && tokens[at].TokenType == TSqlTokenType.Function;
    }

    /// <summary>
    /// `asIdx` is the AS that opens a module's body (`CREATE PROCEDURE dbo.p @a INT AS |`, `CREATE VIEW dbo.v AS |`,
    /// `RETURNS INT AS |`): what follows is a statement. A parameter's `@a AS INT` is not it.
    /// </summary>
    private static bool IsModuleBodyAs(IList<TSqlParserToken> tokens, int asIdx, int stmtFrom)
    {
        if (asIdx < 0 || tokens[asIdx].Offset < stmtFrom || tokens[asIdx].TokenType != TSqlTokenType.As) return false;
        var beforeAs = PrevNonTrivia(tokens, asIdx);
        if (beforeAs < 0 || tokens[beforeAs].TokenType == TSqlTokenType.Variable || !IsTopLevel(tokens, asIdx, stmtFrom)) return false;
        var first = StatementFirst(tokens, stmtFrom);
        if (first < 0 || tokens[first].TokenType is not (TSqlTokenType.Create or TSqlTokenType.Alter)) return false;
        return ModuleHeaderBefore(tokens, first, asIdx, out _);
    }

    /// <summary>
    /// Whether the tokens from <paramref name="first"/> (a CREATE or ALTER) up to <paramref name="end"/> are a module's header
    /// (a procedure, function, view or trigger) whose body has not begun; <paramref name="trigger"/> says which kind.
    /// </summary>
    private static bool ModuleHeaderBefore(IList<TSqlParserToken> tokens, int first, int end, out bool trigger)
    {
        var module = false;
        trigger = false;
        var depth = 0;
        for (var i = NextNonTrivia(tokens, first); i >= 0 && i < end; i = NextNonTrivia(tokens, i))
        {
            var type = tokens[i].TokenType;
            if (type == TSqlTokenType.LeftParenthesis) { depth++; continue; }
            if (type == TSqlTokenType.RightParenthesis) { depth--; continue; }
            if (depth > 0) continue;
            // WITH EXECUTE AS OWNER: the AS names a principal.
            if (type is TSqlTokenType.Exec or TSqlTokenType.Execute && NextNonTrivia(tokens, i) is var execAs && execAs >= 0 && tokens[execAs].TokenType == TSqlTokenType.As)
            {
                i = NextNonTrivia(tokens, execAs);
                if (i < 0) return false;
                continue;
            }
            // A trigger's events: AFTER INSERT, UPDATE, DELETE / FOR ... / INSTEAD OF ...
            if (trigger && type is TSqlTokenType.Insert or TSqlTokenType.Update or TSqlTokenType.Delete) continue;
            if (type == TSqlTokenType.Trigger) trigger = true;
            // A parameter's `@a AS INT` is still the header.
            if (type == TSqlTokenType.As && PrevNonTrivia(tokens, i) is var param && param >= 0 && tokens[param].TokenType == TSqlTokenType.Variable) continue;
            if (type is TSqlTokenType.Procedure or TSqlTokenType.Proc or TSqlTokenType.Function or TSqlTokenType.View or TSqlTokenType.Trigger) module = true;
            // A statement of the body, or another AS at the top level: the body has started already.
            else if (type is TSqlTokenType.As or TSqlTokenType.Select or TSqlTokenType.Begin or TSqlTokenType.Set or TSqlTokenType.Insert
                or TSqlTokenType.Update or TSqlTokenType.Delete or TSqlTokenType.Declare or TSqlTokenType.If or TSqlTokenType.Return
                or TSqlTokenType.While or TSqlTokenType.Exec or TSqlTokenType.Execute)
                return false;
        }
        return module;
    }

    /// <summary>`varIdx` names a procedure's or function's parameter in its header: `CREATE PROCEDURE dbo.p @a INT, @b`.</summary>
    private static bool IsRoutineParameterAt(IList<TSqlParserToken> tokens, int varIdx, int stmtFrom)
    {
        var before = PrevNonTrivia(tokens, varIdx);
        if (before < 0 || tokens[before].Offset < stmtFrom
            || !(tokens[before].TokenType is TSqlTokenType.Comma or TSqlTokenType.LeftParenthesis || IsQuotedOrPlainIdent(tokens[before]))) return false;
        // RETURNS @t names the returned table, not a parameter.
        if (string.Equals(tokens[before].Text, "RETURNS", StringComparison.OrdinalIgnoreCase)) return false;
        var first = StatementFirst(tokens, stmtFrom);
        if (first < 0 || tokens[first].TokenType is not (TSqlTokenType.Create or TSqlTokenType.Alter)) return false;
        var routine = false;
        for (var i = NextNonTrivia(tokens, first); i >= 0 && i < varIdx; i = NextNonTrivia(tokens, i))
            if (tokens[i].TokenType is TSqlTokenType.Procedure or TSqlTokenType.Proc or TSqlTokenType.Function) { routine = true; break; }
            else if (tokens[i].TokenType is TSqlTokenType.Table or TSqlTokenType.View or TSqlTokenType.Trigger) return false;
        return routine && ModuleHeaderBefore(tokens, first, varIdx, out _);
    }

    /// <summary>`prevIdx` is the THEN of a MERGE's `WHEN [NOT] MATCHED [BY ...] [AND ...] THEN`.</summary>
    private static bool IsMergeActionSite(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        if (prevIdx < 0 || tokens[prevIdx].Offset < stmtFrom || tokens[prevIdx].TokenType != TSqlTokenType.Then || !IsTopLevel(tokens, prevIdx, stmtFrom)) return false;
        var depth = 0;
        for (var i = PrevNonTrivia(tokens, prevIdx); i >= 0 && tokens[i].Offset >= stmtFrom; i = PrevNonTrivia(tokens, i))
        {
            var type = tokens[i].TokenType;
            if (type == TSqlTokenType.RightParenthesis) { depth++; continue; }
            if (type == TSqlTokenType.LeftParenthesis) { depth--; continue; }
            if (depth > 0) continue;
            if (type is TSqlTokenType.Then or TSqlTokenType.Case or TSqlTokenType.End) return false;
            if (type == TSqlTokenType.When)
            {
                var next = NextNonTrivia(tokens, i);
                if (next >= 0 && tokens[next].TokenType == TSqlTokenType.Not) next = NextNonTrivia(tokens, next);
                return next >= 0 && IsContextKeyword(tokens[next], "MATCHED") && StatementHasMerge(tokens, i, stmtFrom);
            }
        }
        return false;
    }

    private static bool StatementHasMerge(IList<TSqlParserToken> tokens, int before, int stmtFrom)
    {
        for (var i = before; i >= 0 && tokens[i].Offset >= stmtFrom; i--)
            if (tokens[i].TokenType == TSqlTokenType.Merge) return true;
        return false;
    }

    /// <summary>`open` opens the column list of `OPENJSON(...) WITH (`.</summary>
    private static bool IsOpenJsonWithList(IList<TSqlParserToken> tokens, int open, int stmtFrom)
    {
        var with = PrevNonTrivia(tokens, open);
        if (with < 0 || tokens[with].Offset < stmtFrom || tokens[with].TokenType != TSqlTokenType.With) return false;
        var close = PrevNonTrivia(tokens, with);
        var call = close >= 0 && tokens[close].TokenType == TSqlTokenType.RightParenthesis ? MatchingOpenParen(tokens, close, stmtFrom) : -1;
        var fn = call < 0 ? -1 : PrevNonTrivia(tokens, call);
        return fn >= 0 && string.Equals(tokens[fn].Text, "OPENJSON", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>`addIdx` is the ADD of `ALTER TABLE name ADD`.</summary>
    private static bool IsAlterTableAdd(IList<TSqlParserToken> tokens, int addIdx, int stmtFrom)
    {
        var at = PrevNonTrivia(tokens, addIdx);
        while (at >= 0 && tokens[at].Offset >= stmtFrom && (IsQuotedOrPlainIdent(tokens[at]) || tokens[at].TokenType == TSqlTokenType.Dot)) at = PrevNonTrivia(tokens, at);
        if (at < 0 || tokens[at].Offset < stmtFrom || tokens[at].TokenType != TSqlTokenType.Table) return false;
        var alter = PrevNonTrivia(tokens, at);
        return alter >= 0 && tokens[alter].Offset >= stmtFrom && tokens[alter].TokenType == TSqlTokenType.Alter;
    }

    private static int StatementFirst(IList<TSqlParserToken> tokens, int stmtFrom)
    {
        for (var i = 0; i < tokens.Count; i++)
        {
            if (tokens[i].Offset < stmtFrom || IsTrivia(tokens[i]) || tokens[i].TokenType == TSqlTokenType.Semicolon) continue;
            return tokens[i].TokenType == TSqlTokenType.EndOfFile ? -1 : i;
        }
        return -1;
    }

    private static bool StatementStartsWith(IList<TSqlParserToken> tokens, int stmtFrom, TSqlTokenType type)
    {
        var first = StatementFirst(tokens, stmtFrom);
        return first >= 0 && tokens[first].TokenType == type;
    }

    /// <summary>No parenthesis is open between the statement's start and <paramref name="idx"/>.</summary>
    private static bool IsTopLevel(IList<TSqlParserToken> tokens, int idx, int stmtFrom) => InnermostOpenParen(tokens, idx, stmtFrom) < 0;

    private static int InnermostOpenParen(IList<TSqlParserToken> tokens, int idx, int stmtFrom)
    {
        var depth = 0;
        for (var i = idx - 1; i >= 0 && tokens[i].Offset >= stmtFrom; i--)
        {
            var t = tokens[i].TokenType;
            if (t == TSqlTokenType.RightParenthesis) depth++;
            else if (t == TSqlTokenType.LeftParenthesis && depth-- == 0) return i;
        }
        return -1;
    }

    private static int MatchingOpenParen(IList<TSqlParserToken> tokens, int closeIdx, int stmtFrom)
    {
        var depth = 0;
        for (var i = closeIdx; i >= 0 && tokens[i].Offset >= stmtFrom; i--)
        {
            var t = tokens[i].TokenType;
            if (t == TSqlTokenType.RightParenthesis) depth++;
            else if (t == TSqlTokenType.LeftParenthesis && --depth == 0) return i;
        }
        return -1;
    }

    private static bool IsInJoinOnCondition(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        if (prevIdx < 0 || tokens[prevIdx].Offset < stmtFrom) return false;
        var clause = ActiveClauseKeyword(tokens, prevIdx, stmtFrom);
        // `SET NOCOUNT ON` holds no join.
        if (clause != TSqlTokenType.On || StatementStartsWith(tokens, stmtFrom, TSqlTokenType.Set)) return false;
        // Check that the token right before caret is ON, AND, OR, or `(` so we emit FK predicates cleanly.
        var t = tokens[prevIdx].TokenType;
        // An option's `CHECK_EXPIRATION = ON` is a value, no join's ON.
        if (t == TSqlTokenType.On && PrevNonTrivia(tokens, prevIdx) is var assigned && assigned >= 0 && tokens[assigned].TokenType == TSqlTokenType.EqualsSign) return false;
        return t is TSqlTokenType.On or TSqlTokenType.And or TSqlTokenType.Or or TSqlTokenType.LeftParenthesis;
    }

    private static bool IsInOrderByClause(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom) =>
        ActiveClauseKeyword(tokens, prevIdx, stmtFrom) == TSqlTokenType.Order;

    private static bool IsInOutputClause(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        var depth = 0;
        for (var i = prevIdx; i >= 0 && tokens[i].Offset >= stmtFrom; i--)
        {
            var tok = tokens[i];
            if (IsTrivia(tok)) continue;
            var t = tok.TokenType;
            if (t == TSqlTokenType.RightParenthesis) { depth++; continue; }
            if (t == TSqlTokenType.LeftParenthesis) { if (depth == 0) return false; depth--; continue; }
            if (depth > 0) continue;
            if (IsContextKeyword(tok, "OUTPUT")) return true;
            if (t is TSqlTokenType.Select or TSqlTokenType.From or TSqlTokenType.Join or TSqlTokenType.On
                or TSqlTokenType.Where or TSqlTokenType.Group or TSqlTokenType.Having or TSqlTokenType.Order
                or TSqlTokenType.Set or TSqlTokenType.Values)
                return false;
        }
        return false;
    }

    private static bool IsInsideInsertColumnList(IList<TSqlParserToken> tokens, int prevIdx, int stmtFrom)
    {
        var depth = 0;
        for (var i = prevIdx; i >= 0 && tokens[i].Offset >= stmtFrom; i--)
        {
            var t = tokens[i].TokenType;
            if (IsTrivia(tokens[i])) continue;
            if (t == TSqlTokenType.RightParenthesis) depth++;
            else if (t == TSqlTokenType.LeftParenthesis)
            {
                if (depth == 0)
                {
                    // Walk back across target table name (db.schema.table) to check for INSERT [INTO].
                    var cur = PrevNonTrivia(tokens, i);
                    var sawName = false;
                    while (cur >= 0 && tokens[cur].Offset >= stmtFrom && (IsQuotedOrPlainIdent(tokens[cur]) || tokens[cur].TokenType is TSqlTokenType.Dot or TSqlTokenType.Variable))
                    {
                        sawName = true;
                        cur = PrevNonTrivia(tokens, cur);
                    }
                    if (!sawName || cur < 0) return false;
                    if (tokens[cur].TokenType == TSqlTokenType.Into) cur = PrevNonTrivia(tokens, cur);
                    return cur >= 0 && tokens[cur].TokenType == TSqlTokenType.Insert;
                }
                depth--;
            }
        }
        return false;
    }

    private static TSqlTokenType ActiveClauseKeyword(IList<TSqlParserToken> tokens, int fromIdx, int stmtFrom)
    {
        var depth = 0;
        for (var i = fromIdx; i >= 0 && tokens[i].Offset >= stmtFrom; i--)
        {
            var tok = tokens[i];
            if (IsTrivia(tok)) continue;
            var t = tok.TokenType;
            if (t == TSqlTokenType.RightParenthesis) { depth++; continue; }
            if (t == TSqlTokenType.LeftParenthesis)
            {
                if (depth == 0) return TSqlTokenType.None;
                depth--;
                continue;
            }
            if (depth > 0) continue;
            if (t is TSqlTokenType.Select or TSqlTokenType.From or TSqlTokenType.Join or TSqlTokenType.On
                or TSqlTokenType.Where or TSqlTokenType.Group or TSqlTokenType.Having or TSqlTokenType.Order
                or TSqlTokenType.Set or TSqlTokenType.Values)
                return t;
        }
        return TSqlTokenType.None;
    }
}
