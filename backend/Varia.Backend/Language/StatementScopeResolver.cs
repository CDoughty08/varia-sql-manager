using System.Globalization;
using System.IO;
using System.Text;
using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.BigQuery;
using Varia.Backend.Language.Formatting;
using Varia.Backend.MultiQuery;

namespace Varia.Backend.Language;

/// <summary>
/// QOL-06 statement &amp; scope resolver (<c>language.resolveStatement</c>) for both T-SQL (<see cref="SqlScript.Parse"/> +
/// <see cref="TSql180Parser"/>) and GoogleSQL (<see cref="GoogleSqlScanner.ResolveStatement"/>).
/// Isolates the enclosing statement at the 1-based caret, includes only pure, top-level, unconditional in-scope preambles
/// (never crossing a <c>GO</c> boundary, stripping control-flow guards or replaying writes outside a local table variable),
/// and emits a compact bounded <see cref="LineMapSegment"/> list (max 256 segments).
/// </summary>
internal static class StatementScopeResolver
{
    internal const int MaxScriptCharacters = 1_000_000;
    private const int MaxNotes = 32;

    private const SetOptions SafeRuntimePredicateSetMask =
        SetOptions.NoCount |
        SetOptions.ArithAbort |
        SetOptions.ArithIgnore |
        SetOptions.AnsiDefaults |
        SetOptions.AnsiNulls |
        SetOptions.AnsiNullDfltOn |
        SetOptions.AnsiNullDfltOff |
        SetOptions.AnsiPadding |
        SetOptions.AnsiWarnings |
        SetOptions.ConcatNullYieldsNull |
        SetOptions.NumericRoundAbort |
        SetOptions.QuotedIdentifier |
        SetOptions.XactAbort |
        SetOptions.CursorCloseOnCommit |
        SetOptions.ImplicitTransactions |
        SetOptions.ForcePlan;

    internal static async Task<ResolveStatementResult> ResolveAsync(ResolveStatementArgs args, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var dialect = string.Equals(args.Dialect, Providers.BigQuery, StringComparison.OrdinalIgnoreCase)
            ? Providers.BigQuery
            : Providers.SqlServer;

        if (args.Mode is not (null or "execute" or "format"))
            throw new RequestException("INVALID_PARAMS", "Statement resolution mode must be 'execute' or 'format'.");
        var formatMode = string.Equals(args.Mode, "format", StringComparison.Ordinal);

        if (dialect == Providers.BigQuery)
            return GoogleSqlScanner.ResolveStatement(args.Sql, args.Line, args.Column, args.IncludeBatchSetPreamble, cancellationToken, formatMode);

        return await ResolveTsqlAsync(args.Sql, args.Line, args.Column, args.IncludeBatchSetPreamble, formatMode, cancellationToken)
            .ConfigureAwait(false);
    }

    private static async Task<ResolveStatementResult> ResolveTsqlAsync(
        string sql,
        int line,
        int column,
        bool includeBatchSetPreamble,
        bool formatMode,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(sql))
            return Empty(Providers.SqlServer, "No statement");

        if (sql.Length > MaxScriptCharacters)
            return Empty(Providers.SqlServer, "Script exceeds statement resolver limit",
                [$"Script exceeds the {MaxScriptCharacters.ToString("N0", CultureInfo.InvariantCulture)}-character statement resolution limit."]);

        List<SqlBatch> batches;
        try
        {
            batches = SqlScript.Parse(sql, sourceStartLine: 1);
        }
        catch (RequestException ex)
        {
            return Empty(Providers.SqlServer, "Unable to parse GO batches", [ex.Message]);
        }

        if (batches.Count == 0)
            return Empty(Providers.SqlServer, "No statement");

        // Locate strictly the enclosing GO batch. Never cross a GO boundary.
        var goLines = FindGoLines(sql);
        if (goLines.Contains(line))
            return Empty(Providers.SqlServer, "No statement in this batch", ["Place the caret inside a SQL statement."]);

        SqlBatch? targetBatch = null;
        int batchIndex = -1;
        int targetBatchEndLine = 0;
        var trimmedTrailingBreak = false;
        for (var i = 0; i < batches.Count; i++)
        {
            var b = batches[i];
            var rawEndLine = b.StartLine + CountLineBreaks(b.Sql);
            var endLine = rawEndLine;
            // SqlScript.Parse includes the line break immediately preceding a GO line at the end of batch.Sql;
            // keep batchEndLine strictly before the GO line.
            var clippedGoBreak = false;
            if (goLines.Contains(endLine) && endLine > b.StartLine)
            {
                endLine--;
                clippedGoBreak = true;
            }
            if (line >= b.StartLine && line <= endLine)
            {
                targetBatch = b;
                batchIndex = i;
                targetBatchEndLine = endLine;
                trimmedTrailingBreak = clippedGoBreak;
                break;
            }
        }

        if (targetBatch is null)
            return Empty(Providers.SqlServer, "No statement in this batch", ["Place the caret inside a SQL statement."]);

        var batchLineCount = targetBatchEndLine - targetBatch.StartLine + 1;
        var batchEndSpan = targetBatch.Sql.AsSpan();
        if (trimmedTrailingBreak)
        {
            if (batchEndSpan.Length > 0 && batchEndSpan[^1] == '\n') batchEndSpan = batchEndSpan[..^1];
            if (batchEndSpan.Length > 0 && batchEndSpan[^1] == '\r') batchEndSpan = batchEndSpan[..^1];
        }
        var batchEndCol = LastLineLength(batchEndSpan) + 1;
        var batchRange = new StatementRange(targetBatch.StartLine, 1, targetBatchEndLine, Math.Max(1, batchEndCol), "BATCH");

        if (targetBatch.Sql.Length > ResultNames.MaxParseChars)
        {
            if (formatMode)
                return await ResolveOversizedTsqlFormatFallbackAsync(targetBatch, batchRange, line, Math.Max(1, column), cancellationToken).ConfigureAwait(false);
            return Refused(Providers.SqlServer, "Batch exceeds statement resolver limit",
                [$"Cannot isolate statement: batch exceeds the {ResultNames.MaxParseChars.ToString("N0", CultureInfo.InvariantCulture)}-character parse limit. Select the statement to execute or run the full batch."]);
        }

        if (targetBatch.ParenDepth > ResultNames.MaxParenDepth)
        {
            if (formatMode)
            {
                return Refused(Providers.SqlServer, "Batch exceeds nesting depth limit",
                    [$"Cannot isolate statement for formatting: batch exceeds the maximum parenthesis nesting depth ({ResultNames.MaxParenDepth.ToString(CultureInfo.InvariantCulture)}). Select the statement to format."]);
            }
            return Refused(Providers.SqlServer, "Batch exceeds nesting depth limit",
                [$"Cannot isolate statement: batch exceeds the maximum parenthesis nesting depth ({ResultNames.MaxParenDepth.ToString(CultureInfo.InvariantCulture)}). Select the statement to execute or run the full batch."]);
        }

        // Capture #temp table declarations from earlier GO batches as well so notes can cite them without crossing GO for preambles.
        var earlierBatchTemps = CollectTempTableDeclarationsBefore(batches, batchIndex);

        return await ResultNames.OnParseThreadAsync(
                () => ResolveTsqlBatch(targetBatch, batchRange, batchLineCount, line, Math.Max(1, column), includeBatchSetPreamble, formatMode, earlierBatchTemps, cancellationToken),
                cancellationToken)
            .ConfigureAwait(false);
    }

    private static ResolveStatementResult ResolveTsqlBatch(
        SqlBatch batch,
        StatementRange batchRange,
        int batchLineCount,
        int docLine,
        int docColumn,
        bool includeBatchSetPreamble,
        bool formatMode,
        Dictionary<string, int> earlierBatchTemps,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var parser = new TSql180Parser(initialQuotedIdentifiers: true);
        TSqlFragment fragment;
        IList<ParseError> parseErrors;
        using (var reader = new StringReader(batch.Sql))
            fragment = parser.Parse(reader, out parseErrors);

        var statements = new List<TSqlStatement>();
        if (fragment is TSqlScript script)
        {
            foreach (var parsedBatch in script.Batches)
                statements.AddRange(parsedBatch.Statements);
        }

        if (statements.Count == 0)
        {
            if (parseErrors.Count > 0)
                return formatMode
                    ? Empty(Providers.SqlServer, "No statement at the caret", ["Syntax error prevents locating the statement at the caret."])
                    : FallbackBatch(batch, batchRange, batchLineCount, "Syntax error prevents isolating a single statement. Fix the syntax error, select text, or run the full batch.");
            return Empty(Providers.SqlServer, "No statement in this batch");
        }

        var batchSql = batch.Sql;
        var relLine = docLine - batch.StartLine + 1;
        var spans = new List<TsqlStmtSpan>(statements.Count);
        var minTokenIdx = 0;
        var prevStmtEndLine = 0;
        for (var i = 0; i < statements.Count; i++)
        {
            var (span, lastTokIdx) = ComputeTsqlSpan(statements[i], batchSql, batch.StartLine, minTokenIdx, prevStmtEndLine);
            spans.Add(span);
            if (lastTokIdx >= minTokenIdx) minTokenIdx = lastTokIdx + 1;
            prevStmtEndLine = span.EndLine;
        }

        var primaryIndex = FindCaretTsqlStatementIndex(spans, relLine, docColumn, batch.StartLine);
        var onlyWsBeforeCaret = formatMode && IsOnlyWhitespaceBeforeColumn(batchSql, relLine, docColumn);
        var initialSpan = spans[primaryIndex];
        var caretOutsideInitial = ComparePos(docLine, docColumn, initialSpan.StartLine, initialSpan.StartColumn) < 0
            || ComparePos(docLine, docColumn, initialSpan.EndLine, initialSpan.EndColumn) > 0;
        if (caretOutsideInitial && (!formatMode || onlyWsBeforeCaret))
        {
            for (var i = 0; i < spans.Count; i++)
            {
                if (spans[i].StartLine == docLine && spans[i].StartColumn >= docColumn)
                {
                    // A leading semicolon in ;WITH is outside the span. A comment or
                    // another statement on this line still belongs to the preceding gap.
                    if (formatMode || IsStatementLinePrefix(batchSql, spans[i].StartOffset))
                        primaryIndex = i;
                    break;
                }
            }
        }
        var primaryStmt = statements[primaryIndex];
        var primarySpan = spans[primaryIndex];
        var notes = new List<string>();

        // Fail closed whenever a parse error sits at the caret, inside/between primarySpan and caret,
        // or inside the enclosing inter-statement gap containing the caret (prevents silently executing an adjacent statement).
        if (parseErrors.Count > 0)
        {
            var minCheck = Math.Min(primarySpan.StartLine, docLine);
            var maxCheck = Math.Max(primarySpan.EndLine, docLine);
            var caretInsidePrimary = ComparePos(docLine, docColumn, primarySpan.StartLine, primarySpan.StartColumn) >= 0
                && ComparePos(docLine, docColumn, primarySpan.EndLine, primarySpan.EndColumn) <= 0;
            var gapStart = docLine < primarySpan.StartLine ? batch.StartLine : primarySpan.EndLine;
            var gapEnd = docLine < primarySpan.StartLine
                ? primarySpan.StartLine
                : (primaryIndex + 1 < spans.Count ? spans[primaryIndex + 1].StartLine : batchRange.EndLine);

            var blocksIsolation = parseErrors.Any(e =>
            {
                var errDocLine = batch.StartLine + Math.Max(1, e.Line) - 1;
                if (errDocLine == docLine) return true;
                if (errDocLine >= minCheck && errDocLine <= maxCheck) return true;
                if (!caretInsidePrimary && errDocLine >= gapStart && errDocLine <= gapEnd) return true;
                return false;
            });
            if (blocksIsolation)
                return formatMode
                    ? Empty(Providers.SqlServer, "No statement at the caret", ["Syntax error near caret prevents locating the statement."])
                    : FallbackBatch(batch, batchRange, batchLineCount, "Syntax error near caret prevents isolating a single statement. Fix the syntax error, select text, or run the full batch.");
        }

        if (formatMode)
        {
            if (docLine < primarySpan.StartLine || docLine > primarySpan.EndLine
                || (docLine == primarySpan.StartLine && docColumn < primarySpan.StartColumn && !onlyWsBeforeCaret))
                return Empty(Providers.SqlServer, "No statement at the caret", ["No statement at the caret."]);
            var fmtRange = new StatementRange(primarySpan.StartLine, primarySpan.StartColumn, primarySpan.EndLine, primarySpan.EndColumn, StatementKindLabel(primaryStmt));
            return new ResolveStatementResult(
                Providers.SqlServer,
                Found: true,
                PrimaryRange: fmtRange,
                PreambleRanges: [],
                BatchRange: batchRange,
                EffectiveSql: "",
                LineMap: [],
                Summary: FormatSummary(fmtRange, 0, 0, 0, 0, 0),
                Notes: [],
                IsSingleQuery: primaryStmt is SelectStatement { Into: null },
                FallbackToBatch: false);
        }

        // Control-flow & routine/view safety guard: never strip enclosing guard or extract inner statements.
        if (IsRoutineOrViewDefinition(primaryStmt))
            AddNote(notes, "Inside routine/view definition — executing enclosing statement.");
        else if (IsControlFlowBlock(primaryStmt))
            AddNote(notes, "Inside control-flow block — executing enclosing block.");

        // Analyze preceding top-level statements in the SAME GO batch.
        var tempTableDeclLines = new Dictionary<string, int>(earlierBatchTemps, StringComparer.OrdinalIgnoreCase);
        var tableVarDmlLines = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var unreplayableVarAssignLines = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var omitted = new OmittedStatementVisitor(batch.StartLine, unreplayableVarAssignLines);
        var impureDeclareLines = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var preambleInfos = new TsqlPreambleInfo[primaryIndex];
        var localTables = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        // GOTO can skip a top-level INSERT or jump back and repeat it.
        var allowLocalRows = primaryIndex > 0 && parseErrors.Count == 0 && primaryStmt is SelectStatement { Into: null }
            && !primaryStmt.ScriptTokenStream.Any(t => t.TokenType == TSqlTokenType.GoTo)
            && ReadOnlySqlValidator.InspectSubtree(primaryStmt, batch.StartLine).Count == 0;

        for (var i = 0; i < primaryIndex; i++)
        {
            if ((i & 0xFF) == 0) cancellationToken.ThrowIfCancellationRequested();
            var stmt = statements[i];
            RecordTempTableCreations(stmt, batch.StartLine, tempTableDeclLines);
            var info = AnalyzePrecedingTsqlStatement(stmt, batch.StartLine);
            if (allowLocalRows && stmt is DeclareTableVariableStatement table &&
                IsPureFragment(table) && ReadOnlySqlValidator.InspectSubtree(table, batch.StartLine).Count == 0)
                localTables.UnionWith(info.DeclaredOrAssignedVars);
            if (localTables.Count > 0 && LocalTableInsert(stmt, localTables, batch.StartLine) is { } insert)
                info = insert;
            else
                RecordTableVarDml(stmt, batch.StartLine, tableVarDmlLines);
            preambleInfos[i] = info;

            if (info.Kind == TsqlPreambleKind.None)
            {
                if (stmt is DeclareVariableStatement declStmt)
                    RecordImpureDeclare(declStmt, batch.StartLine, impureDeclareLines);
                else
                    stmt.Accept(omitted);
            }
        }

        // Collect referenced @variables and #temp tables in primary statement.
        var neededVars = CollectReferencedVariables(primaryStmt);
        var referencedTemps = CollectReferencedTempTables(primaryStmt);
        var included = new HashSet<int>();

        if (includeBatchSetPreamble)
        {
            for (var i = 0; i < primaryIndex; i++)
            {
                if (preambleInfos[i].Kind == TsqlPreambleKind.SessionSet)
                {
                    included.Add(i);
                    foreach (var dep in preambleInfos[i].ReferencedVars)
                        neededVars.Add(dep);
                }
            }
        }

        // O(K + V) worklist transitive closure for referenced @scalarVar and @tableVar identifiers.
        var providersByVar = new Dictionary<string, List<int>>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < primaryIndex; i++)
        {
            var info = preambleInfos[i];
            if (info.Kind is not (TsqlPreambleKind.DeclareVar or TsqlPreambleKind.DeclareTableVar or TsqlPreambleKind.PureSetVar or TsqlPreambleKind.LocalInsert))
                continue;
            foreach (var varName in info.DeclaredOrAssignedVars)
            {
                if (!providersByVar.TryGetValue(varName, out var list))
                {
                    list = [];
                    providersByVar[varName] = list;
                }
                list.Add(i);
            }
        }

        var worklist = new Queue<string>(neededVars);
        while (worklist.Count > 0)
        {
            var varName = worklist.Dequeue();
            if (!providersByVar.TryGetValue(varName, out var candidates)) continue;
            foreach (var idx in candidates)
            {
                if (!included.Add(idx)) continue;
                if (included.Count > QueryMessages.MaxLineMapSegments)
                {
                    return Refused(Providers.SqlServer, "Statement preamble exceeds limit",
                        [$"Cannot isolate statement: preamble exceeded {QueryMessages.MaxLineMapSegments} segments. Select the statements to execute or run the full batch."]);
                }
                foreach (var dep in preambleInfos[idx].ReferencedVars)
                {
                    if (neededVars.Add(dep))
                        worklist.Enqueue(dep);
                }
                foreach (var tmp in CollectReferencedTempTables(statements[idx]))
                    referencedTemps.Add(tmp);
            }
        }

        // A declaration or fill may depend on the database in effect at that point,
        // even when another USE precedes the read. Skip superseded, unused switches.
        if (includeBatchSetPreamble)
        {
            var use = -1;
            for (var i = 0; i < primaryIndex; i++)
            {
                if (preambleInfos[i].Kind == TsqlPreambleKind.Use) use = i;
                else if (use >= 0 && included.Contains(i)) included.Add(use);
            }
            if (use >= 0) included.Add(use);
        }

        // If a parse error sits before primarySpan and broke a preceding DECLARE/SET for any needed variable, fail closed.
        if (parseErrors.Count > 0 && parseErrors.Any(e => (batch.StartLine + Math.Max(1, e.Line) - 1) < primarySpan.StartLine))
        {
            var unresolvedVar = neededVars.Any(v => !providersByVar.ContainsKey(v) && !unreplayableVarAssignLines.ContainsKey(v) && !impureDeclareLines.ContainsKey(v));
            if (unresolvedVar)
                return FallbackBatch(batch, batchRange, batchLineCount, "Syntax error earlier in batch may affect variable declarations. Fix the syntax error, select text, or run the full batch.");
        }

        // Fail closed whenever any needed variable or table variable has an impure DECLARE, unreplayable assignment, or other DML before the primary
        // so DML/queries never execute with stale, default, or empty variable state.
        var refusalReasons = new List<string>();
        foreach (var varName in neededVars.OrderBy(v => v, StringComparer.OrdinalIgnoreCase))
        {
            if (tableVarDmlLines.TryGetValue(varName, out var dmlLine))
                AddNote(refusalReasons, $"Cannot isolate statement: table variable {varName} is populated or modified by DML at line {dmlLine} (not replayed). Run the full batch or select the statements to execute.");
            else if (impureDeclareLines.TryGetValue(varName, out var declLine))
                AddNote(refusalReasons, $"Cannot isolate statement: {varName} is initialized by a query or side-effecting expression at line {declLine} (not replayed). Run the full batch or select the statements to execute.");
            else if (unreplayableVarAssignLines.TryGetValue(varName, out var assignLine))
                AddNote(refusalReasons, $"Cannot isolate statement: {varName} is assigned dynamically at line {assignLine} (not replayed). Run the full batch or select the statements to execute.");
        }
        // An omitted conditional SET can change even a literal fill, e.g. DATEFORMAT for a date column.
        if (omitted.SessionChangeLine is { } changeLine && included.Any(i => preambleInfos[i].Kind == TsqlPreambleKind.LocalInsert))
            AddNote(refusalReasons, $"Cannot isolate statement: a session change at line {changeLine} can affect the table variable. Run the full batch or select the statements to execute.");

        // Fail closed when a batch-level runtime session SET (e.g. SET ROWCOUNT @@ROWCOUNT, SET DATEFIRST @@ROWCOUNT)
        // depends on a query or stateful session value and cannot be safely replayed or omitted.
        if (includeBatchSetPreamble)
        {
            for (var i = 0; i < primaryIndex; i++)
            {
                if (preambleInfos[i].Kind != TsqlPreambleKind.ImpureSessionSet) continue;
                var deps = CollectStatefulSessionDependencies(statements[i]).OrderBy(d => d, StringComparer.OrdinalIgnoreCase).ToList();
                var detail = deps.Count > 0 ? $"depends on {string.Join(", ", deps)}" : "uses a query or side-effecting expression";
                AddNote(refusalReasons, $"Cannot isolate statement: session SET at line {spans[i].StartLine} {detail} (not replayed). Run the full batch or select the statements to execute.");
            }
        }
        // Fail closed when earlier statements in this batch were omitted and the primary statement (or any hoisted preamble)
        // reads statement-outcome or session-mutable state (e.g. @@ROWCOUNT, @@ERROR, SCOPE_IDENTITY(), @@TRANCOUNT).
        // Replaying session SETs (like SET NOCOUNT ON) while omitting preceding DML can reset @@ROWCOUNT/@@ERROR
        // and flip IF/WHILE branches. Routine/view definitions only compile objects and do not evaluate their body.
        if (included.Count < primaryIndex)
        {
            foreach (var idx in included.OrderBy(i => i))
            {
                foreach (var dep in CollectStatefulSessionDependencies(statements[idx]).OrderBy(d => d, StringComparer.OrdinalIgnoreCase))
                    AddNote(refusalReasons, $"Cannot isolate statement: preamble at line {spans[idx].StartLine} depends on {dep} from earlier statements in this batch (not replayed). Run the full batch or select the statements to execute.");
            }
            if (!IsRoutineOrViewDefinition(primaryStmt))
            {
                foreach (var dep in CollectStatefulSessionDependencies(primaryStmt).OrderBy(d => d, StringComparer.OrdinalIgnoreCase))
                    AddNote(refusalReasons, $"Cannot isolate statement: depends on {dep} from earlier statements in this batch (not replayed). Run the full batch or select the statements to execute.");
            }
        }
        if (refusalReasons.Count > 0)
            return Refused(Providers.SqlServer, "Cannot isolate statement", refusalReasons);

        // Calm notes for referenced session-scoped #temp tables (never replayed).
        foreach (var tmp in referencedTemps.OrderBy(name => tempTableDeclLines.TryGetValue(name, out var l) ? l : int.MaxValue))
        {
            if (tempTableDeclLines.TryGetValue(tmp, out var declLine))
                AddNote(notes, $"Uses {tmp} from line {declLine}.");
        }

        var sortedIncluded = included.OrderBy(idx => idx).ToList();
        var preambleRanges = new List<StatementRange>(sortedIncluded.Count);
        int declareCount = 0, setCount = 0, useCount = 0, insertCount = 0;
        foreach (var idx in sortedIncluded)
        {
            var span = spans[idx];
            var kind = preambleInfos[idx].Kind switch
            {
                TsqlPreambleKind.DeclareVar or TsqlPreambleKind.DeclareTableVar => "DECLARE",
                TsqlPreambleKind.PureSetVar or TsqlPreambleKind.SessionSet => "SET",
                TsqlPreambleKind.Use => "USE",
                TsqlPreambleKind.LocalInsert => "INSERT",
                _ => "PREAMBLE"
            };
            if (preambleInfos[idx].Kind is TsqlPreambleKind.DeclareVar or TsqlPreambleKind.DeclareTableVar) declareCount++;
            else if (preambleInfos[idx].Kind is TsqlPreambleKind.PureSetVar or TsqlPreambleKind.SessionSet) setCount++;
            else if (preambleInfos[idx].Kind == TsqlPreambleKind.Use) useCount++;
            else if (preambleInfos[idx].Kind == TsqlPreambleKind.LocalInsert) insertCount++;
            preambleRanges.Add(new StatementRange(span.StartLine, span.StartColumn, span.EndLine, span.EndColumn, kind));
        }

        var emitOrder = new List<int>(sortedIncluded.Count + 1);
        emitOrder.AddRange(sortedIncluded);
        emitOrder.Add(primaryIndex);

        var (effectiveSql, lineMap) = BuildEffectiveSqlAndLineMap(
            batchSql,
            emitOrder,
            (idx, emitPos) =>
            {
                var span = spans[idx];
                var slice = batchSql.Substring(span.StartOffset, span.EndOffset - span.StartOffset);
                // If a preamble statement does not end with ';' and the next statement starts with WITH or THROW, terminate the preamble with ';'.
                if (emitPos + 1 < emitOrder.Count && !slice.TrimEnd().EndsWith(';'))
                {
                    var nextStmt = statements[emitOrder[emitPos + 1]];
                    if (StartsWithKeyword(nextStmt, "WITH") || StartsWithKeyword(nextStmt, "THROW"))
                        slice += ";";
                }
                return (slice, span.StartLine, span.StartColumn);
            });

        if (lineMap.Count > QueryMessages.MaxLineMapSegments || preambleRanges.Count > QueryMessages.MaxLineMapSegments)
            return Refused(Providers.SqlServer, "Statement preamble exceeds limit",
                [$"Cannot isolate statement: preamble exceeded {QueryMessages.MaxLineMapSegments} segments. Select the statements to execute or run the full batch."]);

        var primaryRange = new StatementRange(primarySpan.StartLine, primarySpan.StartColumn, primarySpan.EndLine, primarySpan.EndColumn, StatementKindLabel(primaryStmt));
        var summary = FormatSummary(primaryRange, declareCount, setCount, useCount, 0, 0, insertCount);

        return new ResolveStatementResult(
            Providers.SqlServer,
            Found: true,
            PrimaryRange: primaryRange,
            PreambleRanges: preambleRanges,
            BatchRange: batchRange,
            EffectiveSql: effectiveSql,
            LineMap: lineMap,
            Summary: summary,
            Notes: notes,
            IsSingleQuery: preambleRanges.Count == 0 && primaryStmt is SelectStatement { Into: null },
            FallbackToBatch: false);
    }

    internal static (string EffectiveSql, List<LineMapSegment> LineMap) BuildEffectiveSqlAndLineMap(
        string _,
        IReadOnlyList<int> emitOrder,
        Func<int, int, (string Slice, int SourceStartLine, int SourceStartColumn)> sliceOf)
    {
        var sb = new StringBuilder();
        var segments = new List<LineMapSegment>();
        var currentEffLine = 1;

        for (var i = 0; i < emitOrder.Count; i++)
        {
            var (slice, sourceStartLine, sourceStartColumn) = sliceOf(emitOrder[i], i);
            var normalizedCol = Math.Max(1, sourceStartColumn);
            if (i > 0) sb.Append('\n');
            sb.Append(slice);

            var lineCount = CountLineBreaks(slice) + 1;
            if (segments.Count > 0)
            {
                var prev = segments[^1];
                // Never coalesce a mid-line segment (sourceStartColumn > 1) into the previous segment, or its first-line column offset is lost.
                if (normalizedCol == 1
                    && prev.EffectiveStartLine + prev.LineCount == currentEffLine
                    && prev.SourceStartLine + prev.LineCount == sourceStartLine)
                {
                    segments[^1] = prev with { LineCount = prev.LineCount + lineCount };
                }
                else
                {
                    segments.Add(new LineMapSegment(currentEffLine, sourceStartLine, lineCount, normalizedCol));
                }
            }
            else
            {
                segments.Add(new LineMapSegment(currentEffLine, sourceStartLine, lineCount, normalizedCol));
            }
            currentEffLine += lineCount;
        }

        return (sb.ToString(), segments);
    }

    internal static string FormatSummary(
        StatementRange primaryRange,
        int declareCount,
        int setCount,
        int useCount,
        int tempFuncCount,
        int tempTableCount,
        int insertCount = 0)
    {
        var lines = primaryRange.StartLine == primaryRange.EndLine
            ? $"Line {primaryRange.StartLine.ToString(CultureInfo.InvariantCulture)}"
            : $"Lines {primaryRange.StartLine.ToString(CultureInfo.InvariantCulture)}–{primaryRange.EndLine.ToString(CultureInfo.InvariantCulture)}";

        var extras = new List<string>(4);
        if (declareCount > 0) extras.Add($"+{declareCount.ToString(CultureInfo.InvariantCulture)} DECLARE");
        if (setCount > 0) extras.Add($"+{setCount.ToString(CultureInfo.InvariantCulture)} SET");
        if (useCount > 0) extras.Add($"+{useCount.ToString(CultureInfo.InvariantCulture)} USE");
        if (insertCount > 0) extras.Add($"+{insertCount.ToString(CultureInfo.InvariantCulture)} INSERT");
        if (tempFuncCount > 0) extras.Add($"+{tempFuncCount.ToString(CultureInfo.InvariantCulture)} TEMP FUNCTION");
        if (tempTableCount > 0) extras.Add($"+{tempTableCount.ToString(CultureInfo.InvariantCulture)} TEMP TABLE");

        return extras.Count == 0 ? lines : $"{lines} ({string.Join(", ", extras)})";
    }

    private static ResolveStatementResult Empty(string dialect, string summary, IReadOnlyList<string>? notes = null) =>
        new(dialect, Found: false, PrimaryRange: null, PreambleRanges: [], BatchRange: null, EffectiveSql: "", LineMap: [], Summary: summary, Notes: notes ?? []);

    internal static ResolveStatementResult Refused(string dialect, string summary, IReadOnlyList<string> notes) =>
        new(dialect, Found: false, PrimaryRange: null, PreambleRanges: [], BatchRange: null, EffectiveSql: "", LineMap: [], Summary: summary, Notes: notes);

    private static ResolveStatementResult FallbackBatch(SqlBatch batch, StatementRange batchRange, int batchLineCount, string note) =>
        new(Providers.SqlServer,
            Found: true,
            PrimaryRange: batchRange,
            PreambleRanges: [],
            BatchRange: batchRange,
            EffectiveSql: batch.Sql,
            LineMap: [new LineMapSegment(1, batch.StartLine, batchLineCount, 1)],
            Summary: FormatSummary(batchRange, 0, 0, 0, 0, 0),
            Notes: [note],
            IsSingleQuery: false,
            FallbackToBatch: true);

    private static void AddNote(List<string> notes, string message)
    {
        if (notes.Count >= MaxNotes || notes.Exists(existing => string.Equals(existing, message, StringComparison.Ordinal))) return;
        notes.Add(message.Length <= 256 ? message : message[..256]);
    }

    internal readonly record struct TsqlStmtSpan(int StartOffset, int EndOffset, int StartLine, int StartColumn, int EndLine, int EndColumn);

    internal static (TsqlStmtSpan Span, int LastTokenIndex) ComputeTsqlSpan(TSqlStatement stmt, string batchSql, int batchStartLine, int minTokenIndex, int prevStmtEndLine)
    {
        var tokens = stmt.ScriptTokenStream;
        if (tokens is null || stmt.FirstTokenIndex < 0 || stmt.LastTokenIndex < stmt.FirstTokenIndex || stmt.LastTokenIndex >= tokens.Count)
        {
            var fallbackLine = batchStartLine + Math.Max(1, stmt.StartLine) - 1;
            var startOff = Math.Clamp(stmt.StartOffset, 0, batchSql.Length);
            var endOff = Math.Clamp(stmt.StartOffset + Math.Max(0, stmt.FragmentLength), startOff, batchSql.Length);
            return (new TsqlStmtSpan(startOff, endOff, fallbackLine, Math.Max(1, stmt.StartColumn), fallbackLine, Math.Max(1, stmt.StartColumn)), stmt.LastTokenIndex);
        }

        var firstIdx = stmt.FirstTokenIndex;
        // Skip leading semicolon/whitespace tokens (e.g. ";WITH ...") so the highlighted range starts at WITH unless a #Name marker precedes it.
        while (firstIdx < stmt.LastTokenIndex && tokens[firstIdx].TokenType is TSqlTokenType.Semicolon or TSqlTokenType.WhiteSpace)
            firstIdx++;

        // Trim trailing whitespace, comments, and semicolons (ScriptDom attaches trailing ";WITH" semicolons and intervening comments to the preceding statement).
        var lastIdx = stmt.LastTokenIndex;
        while (lastIdx > firstIdx && tokens[lastIdx].TokenType is TSqlTokenType.Semicolon or TSqlTokenType.WhiteSpace
            or TSqlTokenType.SingleLineComment or TSqlTokenType.MultilineComment)
            lastIdx--;

        // Include an immediately following semicolon token belonging to this statement (ignoring intervening horizontal whitespace only).
        var probe = lastIdx + 1;
        while (probe < tokens.Count && tokens[probe].TokenType == TSqlTokenType.WhiteSpace
            && !tokens[probe].Text.Contains('\n', StringComparison.Ordinal)
            && !tokens[probe].Text.Contains('\r', StringComparison.Ordinal))
            probe++;
        if (probe < tokens.Count && tokens[probe].TokenType == TSqlTokenType.Semicolon)
            lastIdx = probe;

        // Extend firstIdx back over directly preceding /* #Name=... */ or -- #Name=... marker comments
        // (never crossing earlier statements, blank lines, unrelated comments, or a trailing marker on prevStmtEndLine).
        var stmtFirstLine = batchStartLine + Math.Max(1, tokens[firstIdx].Line) - 1;
        var earliestMarkerIdx = -1;
        var back = firstIdx - 1;
        var allowLeadingSemicolon = StartsWithKeyword(stmt, "WITH");
        var pendingLineBreaks = 0;
        while (back >= minTokenIndex)
        {
            var tok = tokens[back];
            if (tok.TokenType == TSqlTokenType.WhiteSpace)
            {
                pendingLineBreaks += CountLineBreaks(tok.Text);
                if (pendingLineBreaks > 1) break;
                back--;
                continue;
            }
            if (tok.TokenType == TSqlTokenType.Semicolon && allowLeadingSemicolon && earliestMarkerIdx < 0)
            {
                allowLeadingSemicolon = false;
                back--;
                continue;
            }
            if (tok.TokenType is TSqlTokenType.SingleLineComment or TSqlTokenType.MultilineComment)
            {
                var tokDocLine = batchStartLine + Math.Max(1, tok.Line) - 1;
                if (stmtFirstLine > prevStmtEndLine && tokDocLine == prevStmtEndLine)
                    break;
                var text = tok.Text ?? "";
                ReadOnlySpan<char> body = tok.TokenType == TSqlTokenType.SingleLineComment
                    ? (text.StartsWith("--", StringComparison.Ordinal) ? text.AsSpan(2) : text.AsSpan())
                    : (text.Length >= 4 && text.StartsWith("/*", StringComparison.Ordinal) && text.EndsWith("*/", StringComparison.Ordinal)
                        ? text.AsSpan(2, text.Length - 4)
                        : text.AsSpan());
                if (ResultNames.TryMarker(body, out var markerName) && markerName is not null)
                {
                    earliestMarkerIdx = back;
                    pendingLineBreaks = 0;
                    back--;
                    continue;
                }
                break;
            }
            break;
        }
        if (earliestMarkerIdx >= 0)
            firstIdx = earliestMarkerIdx;

        var firstTok = tokens[firstIdx];
        var lastTok = tokens[lastIdx];
        var startOffset = Math.Clamp(firstTok.Offset, 0, batchSql.Length);
        var endOffset = Math.Clamp(lastTok.Offset + (lastTok.Text?.Length ?? 0), startOffset, batchSql.Length);

        var startLine = batchStartLine + Math.Max(1, firstTok.Line) - 1;
        var startCol = Math.Max(1, firstTok.Column);

        var lastText = lastTok.Text ?? "";
        var extraLines = CountLineBreaks(lastText);
        var endLine = batchStartLine + Math.Max(1, lastTok.Line) - 1 + extraLines;
        var endCol = extraLines == 0
            ? Math.Max(1, lastTok.Column + lastText.Length)
            : LastLineLength(lastText) + 1;

        return (new TsqlStmtSpan(startOffset, endOffset, startLine, startCol, endLine, endCol), lastIdx);
    }

    /// <summary>
    /// Format-mode fallback for GO-less T-SQL batches larger than <see cref="ResultNames.MaxParseChars"/>:
    /// narrows to the enclosing statement window around the caret (handling both semicolon-delimited and
    /// semicolon-less batches via <see cref="TsqlFormatter.TryNarrowToEnclosingStatementWindow"/>) and parses
    /// that bounded window with ScriptDom so statement boundaries match normal batches without merging neighbors.
    /// </summary>
    private static async Task<ResolveStatementResult> ResolveOversizedTsqlFormatFallbackAsync(
        SqlBatch batch,
        StatementRange batchRange,
        int docLine,
        int docColumn,
        CancellationToken cancellationToken)
    {
        if (batch.ParenDepth > ResultNames.MaxParenDepth)
        {
            return Refused(Providers.SqlServer, "Batch exceeds nesting depth limit",
                [$"Cannot isolate statement for formatting: batch exceeds the maximum parenthesis nesting depth ({ResultNames.MaxParenDepth.ToString(CultureInfo.InvariantCulture)}). Select the statement to format."]);
        }

        var batchSql = batch.Sql;
        var relLine = Math.Max(1, docLine - batch.StartLine + 1);
        var tokens = SqlFormatLexer.Tokenize(batchSql, SqlFormatDialect.Tsql, cancellationToken);

        // Compute 0-based line starts inside batchSql so we can map caret and span offsets cleanly.
        var lineStarts = new List<int> { 0 };
        for (var i = 0; i < batchSql.Length; i++)
        {
            if (batchSql[i] == '\n') lineStarts.Add(i + 1);
        }
        var clampedRelLine = Math.Clamp(relLine, 1, lineStarts.Count);
        var lineStartOff = lineStarts[clampedRelLine - 1];
        var lineEndOff = clampedRelLine < lineStarts.Count ? lineStarts[clampedRelLine] - 1 : batchSql.Length;
        if (lineEndOff > lineStartOff && batchSql[lineEndOff - 1] == '\r') lineEndOff--;
        var caretOff = Math.Clamp(lineStartOff + Math.Max(0, docColumn - 1), lineStartOff, lineEndOff);

        var onlyWsBeforeCaret = true;
        for (var k = lineStartOff; k < caretOff && k < batchSql.Length; k++)
        {
            if (!char.IsWhiteSpace(batchSql[k])) { onlyWsBeforeCaret = false; break; }
        }

        static int LineOfOffset(List<int> starts, int offset)
        {
            var lo = 0;
            var hi = starts.Count - 1;
            while (lo <= hi)
            {
                var mid = lo + ((hi - lo) >> 1);
                if (starts[mid] <= offset) lo = mid + 1;
                else hi = mid - 1;
            }
            return Math.Max(1, hi + 1);
        }

        // Binary-search for the first token overlapping clampedRelLine so anchor selection is O(log N).
        var tokLo = 0;
        var tokHi = tokens.Count;
        while (tokLo < tokHi)
        {
            var mid = tokLo + ((tokHi - tokLo) >> 1);
            if (tokens[mid].Start + tokens[mid].Length <= lineStartOff) tokLo = mid + 1;
            else tokHi = mid;
        }

        SqlFormatToken? coveringCaret = null;
        SqlFormatToken? firstAtOrAfterCaretOnLine = null;
        SqlFormatToken? lastBeforeCaretOnLine = null;
        var hasCodeAfterCaret = false;

        for (var i = tokLo; i < tokens.Count; i++)
        {
            var t = tokens[i];
            if (t.IsTrivia || t.IsComment) continue;
            var tEnd = t.Start + t.Length;
            if (t.Start > lineEndOff)
            {
                hasCodeAfterCaret = true;
                break;
            }
            if (t.Start <= caretOff && caretOff <= tEnd)
                coveringCaret ??= t;
            if (t.Start >= caretOff)
            {
                firstAtOrAfterCaretOnLine ??= t;
                hasCodeAfterCaret = true;
            }
            else
            {
                lastBeforeCaretOnLine = t;
            }
        }

        int relAbsStart;
        int relAbsEnd;
        var anchor = coveringCaret
            ?? (onlyWsBeforeCaret ? firstAtOrAfterCaretOnLine : null)
            ?? lastBeforeCaretOnLine;
        if (anchor is { } a)
        {
            relAbsStart = a.Start;
            relAbsEnd = a.Start + a.Length;
        }
        else if (hasCodeAfterCaret)
        {
            relAbsStart = caretOff;
            relAbsEnd = Math.Min(batchSql.Length, caretOff + 1);
        }
        else
        {
            return Empty(Providers.SqlServer, "No statement at the caret", ["No statement at the caret."]);
        }

        TsqlFormatter.TryNarrowToEnclosingStatementWindow(
            tokens,
            segTokStart: 0,
            segStart: 0,
            segEnd: batchSql.Length,
            relAbsStart,
            relAbsEnd,
            out var winStart,
            out var winEnd,
            keepTopLevelBlocks: true);

        if (winEnd <= winStart)
            return Empty(Providers.SqlServer, "No statement at the caret", ["No statement at the caret."]);

        if (winEnd - winStart > ResultNames.MaxParseChars)
        {
            return Refused(Providers.SqlServer, "Statement exceeds formatting parse limit",
                [$"Cannot isolate statement for formatting: statement exceeds the {ResultNames.MaxParseChars.ToString("N0", CultureInfo.InvariantCulture)}-character parse limit. Select the statement to format."]);
        }

        var lastCodeEnd = 0;
        for (var i = tokens.Count - 1; i >= 0; i--)
        {
            var t = tokens[i];
            if (t.IsTrivia || t.IsComment) continue;
            lastCodeEnd = t.Start + t.Length;
            break;
        }

        return await ResultNames.OnParseThreadAsync(() =>
        {
            cancellationToken.ThrowIfCancellationRequested();

            bool TryParseWindow(int wStart, int wEnd, out ResolveStatementResult result, out bool retryable)
            {
                retryable = false;
                var windowSql = batchSql[wStart..wEnd];
                var winStartRelLine = LineOfOffset(lineStarts, wStart);
                var parser = new TSql180Parser(initialQuotedIdentifiers: true);
                TSqlFragment fragment;
                IList<ParseError> parseErrors;
                using (var reader = new StringReader(windowSql))
                    fragment = parser.Parse(reader, out parseErrors);

                var statements = new List<TSqlStatement>();
                if (fragment is TSqlScript script)
                {
                    foreach (var parsedBatch in script.Batches)
                        statements.AddRange(parsedBatch.Statements);
                }

                if (statements.Count == 0)
                {
                    if (parseErrors.Count > 0)
                    {
                        retryable = true;
                        result = Empty(Providers.SqlServer, "No statement at the caret", ["Syntax error prevents locating the statement at the caret."]);
                        return false;
                    }
                    result = Empty(Providers.SqlServer, "No statement in this batch");
                    return false;
                }

                var spans = new List<TsqlStmtSpan>(statements.Count);
                var minTokenIdx = 0;
                var prevRawEndLine = 0;
                for (var i = 0; i < statements.Count; i++)
                {
                    var (rawSpan, lastTokIdx) = ComputeTsqlSpan(statements[i], windowSql, batchStartLine: 1, minTokenIdx, prevRawEndLine);
                    if (lastTokIdx >= minTokenIdx) minTokenIdx = lastTokIdx + 1;
                    prevRawEndLine = rawSpan.EndLine;

                    var absStart = Math.Clamp(wStart + rawSpan.StartOffset, 0, batchSql.Length);
                    var absEnd = Math.Clamp(wStart + rawSpan.EndOffset, absStart, batchSql.Length);
                    var sRelLine = LineOfOffset(lineStarts, absStart);
                    var eRelLine = LineOfOffset(lineStarts, Math.Max(absStart, absEnd - 1));
                    var sCol = Math.Max(1, absStart - lineStarts[sRelLine - 1] + 1);
                    var eCol = Math.Max(1, absEnd - lineStarts[eRelLine - 1] + 1);
                    spans.Add(new TsqlStmtSpan(
                        absStart,
                        absEnd,
                        batch.StartLine + sRelLine - 1,
                        sCol,
                        batch.StartLine + eRelLine - 1,
                        eCol));
                }

                var primaryIndex = FindCaretTsqlStatementIndex(spans, clampedRelLine, docColumn, batch.StartLine);
                var initialSpan = spans[primaryIndex];
                var caretOutsideInitial = ComparePos(docLine, docColumn, initialSpan.StartLine, initialSpan.StartColumn) < 0
                    || ComparePos(docLine, docColumn, initialSpan.EndLine, initialSpan.EndColumn) > 0;
                if (caretOutsideInitial && onlyWsBeforeCaret)
                {
                    for (var i = 0; i < spans.Count; i++)
                    {
                        if (spans[i].StartLine == docLine && spans[i].StartColumn >= docColumn)
                        {
                            primaryIndex = i;
                            break;
                        }
                    }
                }
                var primaryStmt = statements[primaryIndex];
                var primarySpan = spans[primaryIndex];

                if (parseErrors.Count > 0)
                {
                    var minCheck = Math.Min(primarySpan.StartLine, docLine);
                    var maxCheck = Math.Max(primarySpan.EndLine, docLine);
                    var caretInsidePrimary = ComparePos(docLine, docColumn, primarySpan.StartLine, primarySpan.StartColumn) >= 0
                        && ComparePos(docLine, docColumn, primarySpan.EndLine, primarySpan.EndColumn) <= 0;
                    var winStartDocLine = batch.StartLine + winStartRelLine - 1;
                    var gapStart = docLine < primarySpan.StartLine ? winStartDocLine : primarySpan.EndLine;
                    var gapEnd = docLine < primarySpan.StartLine
                        ? primarySpan.StartLine
                        : (primaryIndex + 1 < spans.Count ? spans[primaryIndex + 1].StartLine : batchRange.EndLine);

                    var blocksIsolation = parseErrors.Any(e =>
                    {
                        var errDocLine = winStartDocLine + Math.Max(1, e.Line) - 1;
                        if (errDocLine == docLine) return true;
                        if (errDocLine >= minCheck && errDocLine <= maxCheck) return true;
                        if (!caretInsidePrimary && errDocLine >= gapStart && errDocLine <= gapEnd) return true;
                        return false;
                    });
                    if (blocksIsolation)
                    {
                        retryable = true;
                        result = Empty(Providers.SqlServer, "No statement at the caret", ["Syntax error near caret prevents locating the statement."]);
                        return false;
                    }
                }

                if (docLine < primarySpan.StartLine || docLine > primarySpan.EndLine
                    || (docLine == primarySpan.StartLine && docColumn < primarySpan.StartColumn && !onlyWsBeforeCaret))
                {
                    result = Empty(Providers.SqlServer, "No statement at the caret", ["No statement at the caret."]);
                    return false;
                }

                // Routine/view definitions (CREATE/ALTER PROCEDURE, FUNCTION, TRIGGER, VIEW) span the full batch;
                // refuse instead of returning a truncated fragment when the narrowed window stopped before batch end.
                if (IsRoutineOrViewDefinition(primaryStmt)
                    && wEnd < lastCodeEnd
                    && primaryIndex == statements.Count - 1)
                {
                    result = Refused(Providers.SqlServer, "Statement exceeds formatting parse limit",
                        [$"Cannot isolate statement for formatting: statement exceeds the {ResultNames.MaxParseChars.ToString("N0", CultureInfo.InvariantCulture)}-character parse limit. Select the statement to format."]);
                    return true;
                }

                var fmtRange = new StatementRange(primarySpan.StartLine, primarySpan.StartColumn, primarySpan.EndLine, primarySpan.EndColumn, StatementKindLabel(primaryStmt));
                result = new ResolveStatementResult(
                    Providers.SqlServer,
                    Found: true,
                    PrimaryRange: fmtRange,
                    PreambleRanges: [],
                    BatchRange: batchRange,
                    EffectiveSql: "",
                    LineMap: [],
                    Summary: FormatSummary(fmtRange, 0, 0, 0, 0, 0),
                    Notes: [],
                    IsSingleQuery: primaryStmt is SelectStatement { Into: null },
                    FallbackToBatch: false);
                return true;
            }

            if (TryParseWindow(winStart, winEnd, out var firstResult, out var retryable))
                return firstResult;

            if (retryable
                && TsqlFormatter.TryWidenStatementWindowEnd(
                    tokens,
                    batchSql.Length,
                    winStart,
                    winEnd,
                    ResultNames.MaxParseChars,
                    out var widerEnd))
            {
                TryParseWindow(winStart, widerEnd, out var retryResult, out _);
                return retryResult;
            }

            return firstResult;
        }, cancellationToken).ConfigureAwait(false);
    }

    private static bool IsStatementLinePrefix(string text, int startOffset)
    {
        for (var i = startOffset - 1; i >= 0 && text[i] is not ('\r' or '\n'); i--)
            if (text[i] != ';' && !char.IsWhiteSpace(text[i])) return false;
        return true;
    }

    private static bool IsOnlyWhitespaceBeforeColumn(string text, int relLine, int column)
    {
        if (column <= 1) return true;
        var curLine = 1;
        var lineStart = 0;
        while (curLine < relLine && lineStart < text.Length)
        {
            if (text[lineStart] == '\n') curLine++;
            lineStart++;
        }
        var limit = Math.Min(text.Length, lineStart + (column - 1));
        for (var i = lineStart; i < limit; i++)
        {
            var ch = text[i];
            if (ch is '\r' or '\n') break;
            if (!char.IsWhiteSpace(ch)) return false;
        }
        return true;
    }

    private static int FindCaretTsqlStatementIndex(List<TsqlStmtSpan> spans, int relLine, int column, int batchStartLine)
    {
        var docLine = batchStartLine + relLine - 1;
        var preceding = -1;
        for (var i = 0; i < spans.Count; i++)
        {
            var s = spans[i];
            if (ComparePos(docLine, column, s.StartLine, s.StartColumn) >= 0
                && ComparePos(docLine, column, s.EndLine, s.EndColumn) < 0)
                return i;
            if (ComparePos(s.StartLine, s.StartColumn, docLine, column) <= 0)
                preceding = i;
        }
        return preceding >= 0 ? preceding : 0;
    }

    private static int ComparePos(int lineA, int colA, int lineB, int colB) =>
        lineA != lineB ? lineA.CompareTo(lineB) : colA.CompareTo(colB);

    private static bool IsControlFlowBlock(TSqlStatement stmt) => stmt is
        IfStatement or WhileStatement or TryCatchStatement or BeginEndBlockStatement;

    private static bool IsRoutineOrViewDefinition(TSqlStatement stmt) => stmt is
        ProcedureStatementBodyBase or FunctionStatementBody or TriggerStatementBody or ViewStatementBody;

    private static string StatementKindLabel(TSqlStatement stmt) => stmt switch
    {
        SelectStatement => "SELECT",
        InsertStatement => "INSERT",
        UpdateStatement => "UPDATE",
        DeleteStatement => "DELETE",
        MergeStatement => "MERGE",
        IfStatement => "IF",
        WhileStatement => "WHILE",
        TryCatchStatement => "TRY ... CATCH",
        BeginEndBlockStatement => "BEGIN ... END",
        FunctionStatementBody => "FUNCTION",
        TriggerStatementBody => "TRIGGER",
        ProcedureStatementBodyBase => "PROCEDURE",
        ViewStatementBody => "VIEW",
        DeclareTableVariableStatement => "DECLARE",
        DeclareVariableStatement => "DECLARE",
        SetVariableStatement => "SET",
        UseStatement => "USE",
        _ => "STATEMENT"
    };

    private static bool StartsWithKeyword(TSqlStatement stmt, string keyword)
    {
        var tokens = stmt.ScriptTokenStream;
        if (tokens is null || stmt.FirstTokenIndex < 0 || stmt.FirstTokenIndex >= tokens.Count) return false;
        var idx = stmt.FirstTokenIndex;
        while (idx <= stmt.LastTokenIndex && tokens[idx].TokenType is TSqlTokenType.WhiteSpace or TSqlTokenType.Semicolon)
            idx++;
        return idx <= stmt.LastTokenIndex && string.Equals(tokens[idx].Text, keyword, StringComparison.OrdinalIgnoreCase);
    }

    private enum TsqlPreambleKind : byte { None, DeclareVar, DeclareTableVar, LocalInsert, PureSetVar, SessionSet, ImpureSessionSet, Use }

    private sealed record TsqlPreambleInfo(
        TsqlPreambleKind Kind,
        HashSet<string> DeclaredOrAssignedVars,
        HashSet<string> ReferencedVars);

    // Only rebuild rows in a newly declared table variable for a read. Every other write
    // still reaches RecordTableVarDml, even when the same table also has a safe insert.
    private static TsqlPreambleInfo? LocalTableInsert(TSqlStatement stmt, HashSet<string> tables, int batchStartLine)
    {
        if (stmt is not InsertStatement { WithCtesAndXmlNamespaces: null, OptimizerHints.Count: 0, InsertSpecification:
            { Target: VariableTableReference { Variable.Name: { } name }, OutputClause: null, OutputIntoClause: null,
                TopRowFilter: null, InsertSource: ValuesInsertSource { IsDefaultValues: false } rows } }
            || !tables.Contains(name) || !IsPureFragment(rows)
            || ReadOnlySqlValidator.InspectSubtree(rows, batchStartLine).Count != 0) return null;
        return new(TsqlPreambleKind.LocalInsert, new(StringComparer.OrdinalIgnoreCase) { name }, CollectReferencedVariables(rows));
    }

    private static TsqlPreambleInfo AnalyzePrecedingTsqlStatement(TSqlStatement stmt, int batchStartLine)
    {
        if (stmt is UseStatement)
            return new TsqlPreambleInfo(TsqlPreambleKind.Use, new(StringComparer.OrdinalIgnoreCase), new(StringComparer.OrdinalIgnoreCase));

        if (stmt is DeclareTableVariableStatement declTbl)
        {
            var declared = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (!string.IsNullOrEmpty(declTbl.Body?.VariableName?.Value))
                declared.Add(declTbl.Body.VariableName.Value);
            return new TsqlPreambleInfo(TsqlPreambleKind.DeclareTableVar, declared, new(StringComparer.OrdinalIgnoreCase));
        }

        if (stmt is DeclareVariableStatement declVar)
        {
            if (ReadOnlySqlValidator.InspectSubtree(declVar, batchStartLine).Count > 0)
                return NonePreamble();
            var declared = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var referenced = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var elem in declVar.Declarations)
            {
                if (!string.IsNullOrEmpty(elem.VariableName?.Value))
                    declared.Add(elem.VariableName.Value);
                if (elem.Value is not null)
                {
                    if (!IsPureScalarExpression(elem.Value))
                        return NonePreamble();
                    CollectVariablesInto(elem.Value, referenced);
                }
            }
            foreach (var d in declared) referenced.Remove(d);
            return new TsqlPreambleInfo(TsqlPreambleKind.DeclareVar, declared, referenced);
        }

        if (stmt is SetVariableStatement setVar)
        {
            if (setVar.CursorDefinition is not null || setVar.FunctionCallExists || setVar.Expression is null)
                return NonePreamble();
            if (ReadOnlySqlValidator.InspectSubtree(setVar, batchStartLine).Count > 0)
                return NonePreamble();
            if (!IsPureScalarExpression(setVar.Expression))
                return NonePreamble();

            var assigned = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (!string.IsNullOrEmpty(setVar.Variable?.Name))
                assigned.Add(setVar.Variable.Name);
            var referenced = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            CollectVariablesInto(setVar.Expression, referenced);
            if (setVar.AssignmentKind != AssignmentKind.Equals)
                foreach (var a in assigned) referenced.Add(a);
            return new TsqlPreambleInfo(TsqlPreambleKind.PureSetVar, assigned, referenced);
        }

        var sessionSetKind = ClassifyRuntimeSessionSet(stmt, batchStartLine);
        if (sessionSetKind == TsqlPreambleKind.SessionSet)
            return new TsqlPreambleInfo(TsqlPreambleKind.SessionSet, new(StringComparer.OrdinalIgnoreCase), CollectReferencedVariables(stmt));
        if (sessionSetKind == TsqlPreambleKind.ImpureSessionSet)
            return new TsqlPreambleInfo(TsqlPreambleKind.ImpureSessionSet, new(StringComparer.OrdinalIgnoreCase), new(StringComparer.OrdinalIgnoreCase));

        return NonePreamble();
    }

    private static TsqlPreambleInfo NonePreamble() =>
        new(TsqlPreambleKind.None, new(StringComparer.OrdinalIgnoreCase), new(StringComparer.OrdinalIgnoreCase));

    private static TsqlPreambleKind ClassifyRuntimeSessionSet(TSqlStatement stmt, int batchStartLine)
    {
        if (stmt is SetTransactionIsolationLevelStatement or SetStatisticsStatement)
            return TsqlPreambleKind.SessionSet;
        if (stmt is PredicateSetStatement pred)
            return pred.Options != SetOptions.None && (pred.Options & ~SafeRuntimePredicateSetMask) == 0
                ? TsqlPreambleKind.SessionSet
                : TsqlPreambleKind.None;
        if (stmt is SetRowCountStatement or SetOffsetsStatement or SetTextSizeStatement)
        {
            return ReadOnlySqlValidator.InspectSubtree(stmt, batchStartLine).Count == 0 && IsPureFragment(stmt)
                ? TsqlPreambleKind.SessionSet
                : TsqlPreambleKind.ImpureSessionSet;
        }
        if (stmt is SetCommandStatement setCmd)
        {
            if (setCmd.Commands.Count == 0) return TsqlPreambleKind.None;
            foreach (var cmd in setCmd.Commands)
            {
                if (cmd is not GeneralSetCommand gen || gen.CommandType is not (
                    GeneralSetCommandType.DateFormat or
                    GeneralSetCommandType.DateFirst or
                    GeneralSetCommandType.DeadlockPriority or
                    GeneralSetCommandType.Language or
                    GeneralSetCommandType.LockTimeout or
                    GeneralSetCommandType.QueryGovernorCostLimit))
                    return TsqlPreambleKind.None;
            }
            return ReadOnlySqlValidator.InspectSubtree(setCmd, batchStartLine).Count == 0 && IsPureFragment(setCmd)
                ? TsqlPreambleKind.SessionSet
                : TsqlPreambleKind.ImpureSessionSet;
        }
        return TsqlPreambleKind.None;
    }

    private static readonly HashSet<string> StatefulSessionGlobals = new(StringComparer.OrdinalIgnoreCase)
    {
        "@@ROWCOUNT", "@@ERROR", "@@IDENTITY", "@@FETCH_STATUS", "@@TRANCOUNT", "@@PROCID", "@@CURSOR_ROWS",
        "@@DATEFIRST", "@@LOCK_TIMEOUT", "@@TEXTSIZE", "@@OPTIONS", "@@LANGUAGE"
    };

    private static readonly HashSet<string> CatchErrorFunctions = new(StringComparer.OrdinalIgnoreCase)
    {
        "ERROR_NUMBER", "ERROR_MESSAGE", "ERROR_STATE", "ERROR_SEVERITY", "ERROR_LINE", "ERROR_PROCEDURE"
    };

    private static readonly HashSet<string> StatefulSessionFunctions = new(StringComparer.OrdinalIgnoreCase)
    {
        "SCOPE_IDENTITY", "IDENT_CURRENT", "ROWCOUNT_BIG", "RAND",
        "ERROR_NUMBER", "ERROR_MESSAGE", "ERROR_STATE", "ERROR_SEVERITY", "ERROR_LINE", "ERROR_PROCEDURE",
        "XACT_STATE", "SESSION_CONTEXT", "CONTEXT_INFO", "CURSOR_STATUS", "CURRENT_TRANSACTION_ID"
    };

    private static bool IsPureScalarExpression(ScalarExpression expr) => IsPureFragment(expr);

    private static bool IsPureFragment(TSqlFragment fragment)
    {
        var checker = new PureExpressionVisitor();
        fragment.Accept(checker);
        return checker.IsPure;
    }

    private sealed class PureExpressionVisitor : TSqlFragmentVisitor
    {
        public bool IsPure { get; private set; } = true;

        public override void Visit(ScalarSubquery node) => IsPure = false;
        public override void Visit(QueryExpression node) => IsPure = false;
        public override void Visit(NextValueForExpression node) => IsPure = false;
        public override void Visit(OpenRowsetTableReference node) => IsPure = false;
        public override void Visit(OpenQueryTableReference node) => IsPure = false;
        public override void Visit(GlobalVariableExpression node)
        {
            if (!string.IsNullOrEmpty(node.Name) && StatefulSessionGlobals.Contains(node.Name))
                IsPure = false;
        }
        public override void Visit(VariableReference node)
        {
            if (!string.IsNullOrEmpty(node.Name) && StatefulSessionGlobals.Contains(node.Name))
                IsPure = false;
        }
        public override void Visit(FunctionCall node)
        {
            // Schema-qualified / multi-part UDF calls (e.g. dbo.fn_Compute()) are not guaranteed side-effect-free or pure literals.
            if (node.CallTarget is MultiPartIdentifierCallTarget)
            {
                IsPure = false;
                return;
            }
            if (!string.IsNullOrEmpty(node.FunctionName?.Value) && StatefulSessionFunctions.Contains(node.FunctionName.Value))
                IsPure = false;
        }
    }

    private static HashSet<string> CollectStatefulSessionDependencies(TSqlFragment fragment)
    {
        var deps = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var visitor = new StatefulSessionReferenceVisitor(deps);
        fragment.Accept(visitor);
        return deps;
    }

    private sealed class StatefulSessionReferenceVisitor(HashSet<string> deps) : TSqlFragmentVisitor
    {
        private int _catchDepth;

        public override void ExplicitVisit(TryCatchStatement node)
        {
            node.TryStatements?.Accept(this);
            _catchDepth++;
            try
            {
                node.CatchStatements?.Accept(this);
            }
            finally
            {
                _catchDepth--;
            }
        }

        public override void Visit(GlobalVariableExpression node)
        {
            if (!string.IsNullOrEmpty(node.Name) && StatefulSessionGlobals.Contains(node.Name))
                deps.Add(node.Name.ToUpperInvariant());
        }

        public override void Visit(VariableReference node)
        {
            if (!string.IsNullOrEmpty(node.Name) && StatefulSessionGlobals.Contains(node.Name))
                deps.Add(node.Name.ToUpperInvariant());
        }

        public override void Visit(FunctionCall node)
        {
            if (node.CallTarget is not null) return;
            var name = node.FunctionName?.Value;
            if (string.IsNullOrEmpty(name)) return;
            if (_catchDepth > 0 && CatchErrorFunctions.Contains(name)) return;
            if (StatefulSessionFunctions.Contains(name))
                deps.Add($"{name.ToUpperInvariant()}()");
        }
    }

    private static HashSet<string> CollectReferencedVariables(TSqlFragment fragment)
    {
        var vars = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        CollectVariablesInto(fragment, vars);
        return vars;
    }

    private static void CollectVariablesInto(TSqlFragment fragment, HashSet<string> vars)
    {
        var visitor = new VariableReferenceVisitor(vars);
        fragment.Accept(visitor);
    }

    private sealed class VariableReferenceVisitor(HashSet<string> vars) : TSqlFragmentVisitor
    {
        public override void Visit(VariableReference node)
        {
            if (!string.IsNullOrEmpty(node.Name) && node.Name.StartsWith('@') && !node.Name.StartsWith("@@", StringComparison.Ordinal))
                vars.Add(node.Name);
        }

        public override void Visit(VariableTableReference node)
        {
            if (!string.IsNullOrEmpty(node.Variable?.Name) && node.Variable.Name.StartsWith('@'))
                vars.Add(node.Variable.Name);
        }
    }

    private static HashSet<string> CollectReferencedTempTables(TSqlFragment fragment)
    {
        var temps = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var visitor = new TempTableReferenceVisitor(temps);
        fragment.Accept(visitor);
        return temps;
    }

    private sealed class TempTableReferenceVisitor(HashSet<string> temps) : TSqlFragmentVisitor
    {
        public override void Visit(NamedTableReference node)
        {
            var baseName = node.SchemaObject?.BaseIdentifier?.Value;
            if (!string.IsNullOrEmpty(baseName) && baseName.StartsWith('#') && !baseName.StartsWith("##", StringComparison.Ordinal))
                temps.Add(baseName);
        }
    }

    private static void RecordTempTableCreations(TSqlStatement stmt, int batchStartLine, Dictionary<string, int> declLines)
    {
        var visitor = new TempTableCreationVisitor(batchStartLine, declLines);
        stmt.Accept(visitor);
    }

    private sealed class TempTableCreationVisitor(int batchStartLine, Dictionary<string, int> declLines) : TSqlFragmentVisitor
    {
        public override void Visit(CreateTableStatement node)
        {
            var baseName = node.SchemaObjectName?.BaseIdentifier?.Value;
            if (!string.IsNullOrEmpty(baseName) && baseName.StartsWith('#') && !baseName.StartsWith("##", StringComparison.Ordinal))
                declLines.TryAdd(baseName, batchStartLine + Math.Max(1, node.StartLine) - 1);
        }

        public override void Visit(SelectStatement node)
        {
            var baseName = node.Into?.BaseIdentifier?.Value;
            if (!string.IsNullOrEmpty(baseName) && baseName.StartsWith('#') && !baseName.StartsWith("##", StringComparison.Ordinal))
                declLines.TryAdd(baseName, batchStartLine + Math.Max(1, node.StartLine) - 1);
        }
    }

    private static void RecordTableVarDml(TSqlStatement stmt, int batchStartLine, Dictionary<string, int> dmlLines)
    {
        var visitor = new TableVarDmlVisitor(batchStartLine, dmlLines);
        stmt.Accept(visitor);
        // A writable CTE or derived table can hide the target behind more than one alias.
        // Do not rebuild a table from just its earlier inserts when it could be that target.
        if (visitor.HasIndirectTarget && visitor.HasDerivedSource && visitor.Tables is { } tables)
            foreach (var name in tables)
                dmlLines.TryAdd(name, batchStartLine + Math.Max(1, stmt.StartLine) - 1);
    }

    private sealed class TableVarDmlVisitor(int batchStartLine, Dictionary<string, int> dmlLines) : TSqlFragmentVisitor
    {
        public bool HasIndirectTarget { get; private set; }
        public bool HasDerivedSource { get; private set; }
        public HashSet<string>? Tables { get; private set; }

        public override void Visit(CommonTableExpression node) => HasDerivedSource = true;
        public override void Visit(QueryDerivedTable node) => HasDerivedSource = true;
        public override void Visit(VariableTableReference node)
        {
            if (node.Variable?.Name is { Length: > 0 } name)
                (Tables ??= new(StringComparer.OrdinalIgnoreCase)).Add(name);
        }

        private void RecordTarget(TableReference? target, FromClause? fromClause, int startLine)
        {
            var docLine = batchStartLine + Math.Max(1, startLine) - 1;
            if (target is VariableTableReference v && !string.IsNullOrEmpty(v.Variable?.Name))
            {
                dmlLines.TryAdd(v.Variable.Name, docLine);
                return;
            }
            if (target is NamedTableReference { SchemaObject.Identifiers.Count: 1 }) HasIndirectTarget = true;
            if (target is NamedTableReference named && fromClause is not null
                && named.SchemaObject?.BaseIdentifier?.Value is { Length: > 0 } targetAlias)
            {
                fromClause.Accept(new AliasedTableVarFinder(targetAlias, docLine, dmlLines));
            }
        }

        public override void Visit(InsertSpecification node) => RecordTarget(node.Target, null, node.StartLine);
        public override void Visit(UpdateSpecification node) => RecordTarget(node.Target, node.FromClause, node.StartLine);
        public override void Visit(DeleteSpecification node) => RecordTarget(node.Target, node.FromClause, node.StartLine);
        public override void Visit(MergeSpecification node) => RecordTarget(node.Target, null, node.StartLine);
        public override void Visit(OutputIntoClause node) => RecordTarget(node.IntoTable, null, node.StartLine);
        public override void Visit(ReceiveStatement node) => RecordTarget(node.Into, null, node.StartLine);
    }

    private sealed class AliasedTableVarFinder(string targetAlias, int docLine, Dictionary<string, int> dmlLines) : TSqlFragmentVisitor
    {
        // An alias in an EXISTS predicate can shadow a later target in the outer FROM.
        public override void ExplicitVisit(QuerySpecification node) { }

        public override void Visit(VariableTableReference node)
        {
            if (node.Alias?.Value is { Length: > 0 } alias
                && string.Equals(alias, targetAlias, StringComparison.OrdinalIgnoreCase)
                && !string.IsNullOrEmpty(node.Variable?.Name))
            {
                dmlLines.TryAdd(node.Variable.Name, docLine);
            }
        }
    }

    private static void RecordImpureDeclare(DeclareVariableStatement stmt, int batchStartLine, Dictionary<string, int> impureDeclareLines)
    {
        foreach (var elem in stmt.Declarations)
        {
            if (!string.IsNullOrEmpty(elem.VariableName?.Value))
                impureDeclareLines[elem.VariableName.Value] = batchStartLine + Math.Max(1, elem.StartLine) - 1;
        }
    }

    private sealed class OmittedStatementVisitor(int batchStartLine, Dictionary<string, int> assignLines) : TSqlFragmentVisitor
    {
        public int? SessionChangeLine { get; private set; }

        public override void Visit(TSqlStatement node)
        {
            if (SessionChangeLine is null && node is not SetVariableStatement &&
                (node is UseStatement or ExecuteAsStatement or RevertStatement ||
                    StartsWithKeyword(node, "SET") || StartsWithKeyword(node, "SETUSER")))
                SessionChangeLine = batchStartLine + Math.Max(1, node.StartLine) - 1;
        }

        public override void Visit(DeclareVariableElement node)
        {
            if (!string.IsNullOrEmpty(node.VariableName?.Value))
                assignLines[node.VariableName.Value] = batchStartLine + Math.Max(1, node.StartLine) - 1;
        }

        public override void Visit(SetVariableStatement node)
        {
            if (!string.IsNullOrEmpty(node.Variable?.Name))
                assignLines[node.Variable.Name] = batchStartLine + Math.Max(1, node.StartLine) - 1;
        }

        public override void Visit(SelectSetVariable node)
        {
            if (!string.IsNullOrEmpty(node.Variable?.Name))
                assignLines[node.Variable.Name] = batchStartLine + Math.Max(1, node.StartLine) - 1;
        }

        public override void Visit(AssignmentSetClause node)
        {
            if (!string.IsNullOrEmpty(node.Variable?.Name))
                assignLines[node.Variable.Name] = batchStartLine + Math.Max(1, node.StartLine) - 1;
        }

        public override void Visit(ExecuteSpecification node)
        {
            if (!string.IsNullOrEmpty(node.Variable?.Name))
                assignLines[node.Variable.Name] = batchStartLine + Math.Max(1, node.StartLine) - 1;
        }

        public override void Visit(ExecuteParameter node)
        {
            if (node.IsOutput && node.ParameterValue is VariableReference v && !string.IsNullOrEmpty(v.Name))
                assignLines[v.Name] = batchStartLine + Math.Max(1, node.StartLine) - 1;
        }

        public override void Visit(FetchCursorStatement node)
        {
            var docLine = batchStartLine + Math.Max(1, node.StartLine) - 1;
            foreach (var v in node.IntoVariables)
            {
                if (!string.IsNullOrEmpty(v.Name))
                    assignLines[v.Name] = docLine;
            }
        }
    }

    private static Dictionary<string, int> CollectTempTableDeclarationsBefore(IReadOnlyList<SqlBatch> batches, int targetIndex)
    {
        var result = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        if (targetIndex <= 0) return result;
        // Token/comment/string-aware lexical scan for CREATE TABLE [#]name or SELECT ... INTO [#]name in earlier GO batches
        // (ignoring comments, string literals, and INSERT/MERGE INTO #t).
        for (var i = 0; i < targetIndex; i++)
        {
            var b = batches[i];
            if (b.Sql.IndexOf('#') < 0) continue;
            var line = b.StartLine;
            var text = b.Sql;
            string prevPrevWord = "";
            string prevWord = "";
            var commentDepth = 0;
            var pos = 0;
            while (pos < text.Length)
            {
                var c = text[pos];
                var next = pos + 1 < text.Length ? text[pos + 1] : '\0';
                if (c == '\r') { pos += next == '\n' ? 2 : 1; line++; continue; }
                if (c == '\n') { pos++; line++; continue; }
                if (commentDepth > 0)
                {
                    if (c == '/' && next == '*') { commentDepth++; pos += 2; }
                    else if (c == '*' && next == '/') { commentDepth--; pos += 2; }
                    else pos++;
                    continue;
                }
                if (c == '-' && next == '-')
                {
                    pos += 2;
                    while (pos < text.Length && text[pos] is not ('\r' or '\n')) pos++;
                    continue;
                }
                if (c == '/' && next == '*') { commentDepth = 1; pos += 2; continue; }
                if (c == '\'')
                {
                    pos++;
                    while (pos < text.Length)
                    {
                        if (text[pos] == '\r') { pos += (pos + 1 < text.Length && text[pos + 1] == '\n') ? 2 : 1; line++; continue; }
                        if (text[pos] == '\n') { pos++; line++; continue; }
                        if (text[pos] == '\'')
                        {
                            if (pos + 1 < text.Length && text[pos + 1] == '\'') { pos += 2; continue; }
                            pos++;
                            break;
                        }
                        pos++;
                    }
                    prevPrevWord = prevWord;
                    prevWord = "";
                    continue;
                }
                if (c is '[' or '"')
                {
                    var close = c == '[' ? ']' : '"';
                    var startLine = line;
                    pos++;
                    var sb = new StringBuilder();
                    while (pos < text.Length)
                    {
                        if (text[pos] == '\r') { sb.Append('\r'); pos += (pos + 1 < text.Length && text[pos + 1] == '\n') ? 2 : 1; line++; continue; }
                        if (text[pos] == '\n') { sb.Append('\n'); pos++; line++; continue; }
                        if (text[pos] == close)
                        {
                            if (pos + 1 < text.Length && text[pos + 1] == close) { sb.Append(close); pos += 2; continue; }
                            pos++;
                            break;
                        }
                        sb.Append(text[pos++]);
                    }
                    var ident = sb.ToString();
                    if (ident.Length > 1 && ident[0] == '#' && ident[1] != '#')
                    {
                        if ((prevWord.Equals("TABLE", StringComparison.OrdinalIgnoreCase) && prevPrevWord.Equals("CREATE", StringComparison.OrdinalIgnoreCase))
                            || (prevWord.Equals("INTO", StringComparison.OrdinalIgnoreCase) && !prevPrevWord.Equals("INSERT", StringComparison.OrdinalIgnoreCase) && !prevPrevWord.Equals("MERGE", StringComparison.OrdinalIgnoreCase)))
                            result.TryAdd(ident, startLine);
                    }
                    prevPrevWord = prevWord;
                    prevWord = ident;
                    continue;
                }
                if (char.IsWhiteSpace(c)) { pos++; continue; }
                if (IsIdentChar(c))
                {
                    var start = pos;
                    while (pos < text.Length && IsIdentChar(text[pos])) pos++;
                    var word = text[start..pos];
                    if (word.Length > 1 && word[0] == '#' && word[1] != '#')
                    {
                        if ((prevWord.Equals("TABLE", StringComparison.OrdinalIgnoreCase) && prevPrevWord.Equals("CREATE", StringComparison.OrdinalIgnoreCase))
                            || (prevWord.Equals("INTO", StringComparison.OrdinalIgnoreCase) && !prevPrevWord.Equals("INSERT", StringComparison.OrdinalIgnoreCase) && !prevPrevWord.Equals("MERGE", StringComparison.OrdinalIgnoreCase)))
                            result.TryAdd(word, line);
                    }
                    prevPrevWord = prevWord;
                    prevWord = word;
                    continue;
                }
                prevPrevWord = prevWord;
                prevWord = "";
                pos++;
            }
        }
        return result;
    }

    private static HashSet<int> FindGoLines(string sql)
    {
        var goLines = new HashSet<int>();
        var quote = 0; // 0=none, 1=', 2=", 3=[
        var commentDepth = 0;
        var lineNumber = 1;
        char[] lineBuffer = [];
        for (var offset = 0; offset < sql.Length; lineNumber++)
        {
            var end = offset;
            while (end < sql.Length && sql[end] is not ('\r' or '\n')) end++;
            var width = end - offset;
            if (width > lineBuffer.Length)
                lineBuffer = new char[Math.Max(width, Math.Min(sql.Length, Math.Max(64, lineBuffer.Length * 2)))];
            var visible = lineBuffer.AsSpan(0, width);
            visible.Fill(' ');
            if (quote != 0 && visible.Length > 0) visible[0] = '\u0001';
            for (var i = 0; i < visible.Length; i++)
            {
                var c = sql[offset + i];
                var next = i + 1 < visible.Length ? sql[offset + i + 1] : '\0';
                if (commentDepth > 0)
                {
                    if (c == '/' && next == '*') { commentDepth++; i++; }
                    else if (c == '*' && next == '/') { commentDepth--; i++; }
                }
                else if (quote != 0)
                {
                    var closing = quote == 1 ? '\'' : quote == 2 ? '"' : ']';
                    if (c == closing) { if (next == closing) i++; else quote = 0; }
                }
                else if (c == '-' && next == '-') break;
                else if (c == '/' && next == '*') { commentDepth++; i++; }
                else if (c is '\'' or '"' or '[') { visible[i] = '\u0001'; quote = c == '\'' ? 1 : c == '"' ? 2 : 3; }
                else visible[i] = c;
            }
            ReadOnlySpan<char> trimmed = visible.Trim();
            if (trimmed.Length >= 2 && trimmed[..2].Equals("GO", StringComparison.OrdinalIgnoreCase)
                && (trimmed.Length == 2 || !IsIdentChar(trimmed[2]) && trimmed[2] != ':'))
                goLines.Add(lineNumber);

            offset = end;
            if (offset < sql.Length && sql[offset] == '\r') offset++;
            if (offset < sql.Length && sql[offset] == '\n') offset++;
        }
        return goLines;
    }

    private static bool IsIdentChar(char c) => char.IsLetterOrDigit(c) || c is '_' or '$' or '#' or '@';

    internal static int CountLineBreaks(ReadOnlySpan<char> text)
    {
        var count = 0;
        for (var i = 0; i < text.Length; i++)
        {
            if (text[i] == '\r')
            {
                if (i + 1 < text.Length && text[i + 1] == '\n') i++;
                count++;
            }
            else if (text[i] == '\n')
            {
                count++;
            }
        }
        return count;
    }

    private static int LastLineLength(ReadOnlySpan<char> text)
    {
        var len = 0;
        for (var i = text.Length - 1; i >= 0; i--)
        {
            if (text[i] is '\r' or '\n') break;
            len++;
        }
        return len;
    }
}
