using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.BigQuery;

namespace Varia.Backend;

// Index is the retained grid's zero-based position. Parts themselves are always in source order.
// For scripts these orders need not agree. Never reassign a child by name, shape or listing order.
internal sealed record QueryRunPart(int Start, int End, int Index, int BatchNumber, int Width, uint ResultId,
    QueryRunColumn[]? Schema = null, string? JobId = null, bool? TotalVerified = null);
internal sealed record RunProjection(int Start, int End, int Batch, string?[] Names, int Index, string? JobId = null);

/// <summary>Short-lived execution observations. One shared column allowance, even when every grid is wide.</summary>
internal sealed class RunObservations
{
    internal int Remaining { get; private set; } = QueryRunEvidence.MaxColumns;
    internal Dictionary<int, QueryRunColumn[]> Columns { get; } = [];
    internal Dictionary<string, (int Index, BigQueryChild Child, long? ReportedTotal)> Children { get; } = new(StringComparer.Ordinal);

    internal void Add(int index, QueryRunColumn[]? columns, BigQueryChild? child = null, long? reportedTotal = null)
    {
        if (index is < 0 or >= QueryRunEvidence.MaxParts) return;
        if (child is not null) Children.TryAdd(child.Id, (index, child, reportedTotal));
        if (columns is null || columns.Length > Remaining) return;
        Columns[index] = columns;
        Remaining -= columns.Length;
    }
}

internal static partial class QueryRunEvidence
{
    // 16 ASCII job ids of up to 1,024 bytes plus the shared 256-column allowance fit the 256 KiB envelope.
    internal const int MaxParts = 16;

    // A server syntax error may also have come from a nested EXEC. Require our own parse to
    // fail, and accept only a single SELECT name list, never another command or a write.
    private static bool RefusedSelect(IList<TSqlParserToken> tokens)
    {
        var select = false;
        var ended = false;
        foreach (var token in tokens)
        {
            var type = token.TokenType;
            if (type is TSqlTokenType.WhiteSpace or TSqlTokenType.MultilineComment or TSqlTokenType.SingleLineComment or TSqlTokenType.EndOfFile) continue;
            if (type == TSqlTokenType.Semicolon) { ended = select; continue; }
            if (ended) return false;
            if (!select)
            {
                if (type != TSqlTokenType.Select) return false;
                select = true;
                continue;
            }
            if (type is not (TSqlTokenType.Identifier or TSqlTokenType.QuotedIdentifier or TSqlTokenType.AsciiStringOrQuotedIdentifier
                or TSqlTokenType.Dot or TSqlTokenType.Comma or TSqlTokenType.Star or TSqlTokenType.Integer or TSqlTokenType.As
                or TSqlTokenType.Distinct or TSqlTokenType.From)) return false;
        }
        return select;
    }

    private static RunStatement? ParseBatches(string sql, List<SqlBatch> batches, CancellationToken token, bool failedSelectOnly, bool syntaxRejected)
    {
        var projections = new List<RunProjection>();
        var failedSelect = false;
        var resettingStatistics = false;
        int? start = null;
        var end = 0;
        for (var b = 0; b < batches.Count; b++)
        {
            token.ThrowIfCancellationRequested();
            var batch = batches[b];
            if (batch.RepeatCount != 1 || batch.ParenDepth > ResultNames.MaxParenDepth || batch.SourceOffset < end
                || batch.SourceOffset > sql.Length - batch.Sql.Length
                || !sql.AsSpan(batch.SourceOffset, batch.Sql.Length).SequenceEqual(batch.Sql)) return null;
            using var reader = new StringReader(batch.Sql);
            var parser = new TSql180Parser(initialQuotedIdentifiers: true);
            var tokens = parser.GetTokenStream(reader, out var lexical);
            if (lexical.Count > 0 || !Language.TsqlDiagnosticService.BoundedDiagnosticSyntax(tokens)) return null;
            var fragment = parser.Parse(tokens, out var errors);
            if (failedSelectOnly && syntaxRejected && errors.Count != 0 && !token.IsCancellationRequested
                && batches.Count == 1 && RefusedSelect(tokens)) return new("session", 0, sql.Length);
            if (errors.Count != 0 || token.IsCancellationRequested || fragment is not TSqlScript { Batches: [var script] }
                || script.Statements.Count == 0) return null;
            var single = batches.Count == 1 && batch.Sql == sql && script.Statements.Count == 1;
            foreach (var statement in script.Statements)
            {
                var from = batch.SourceOffset + statement.StartOffset;
                start ??= from;
                end = from + statement.FragmentLength;
                // An error can leave later commands unexecuted. Check the entire submission, even across GO.
                // A read-only SELECT preserves the session chain but supplies no successful-run observations.
                if (failedSelectOnly)
                {
                    if (statement is DeclareVariableStatement variables && variables.Declarations.All(d =>
                        d.DataType is SqlDataTypeReference && d.Value is null or Literal)) continue;
                    if (statement is not SelectStatement || ResultNames.Classify(statement).Class != StatementClass.One
                        || MultiQuery.ReadOnlySqlValidator.InspectSubtree(statement, 1).Count != 0) return null;
                    failedSelect = true;
                    continue;
                }
                if (single && statement is InsertStatement or UpdateStatement or DeleteStatement or MergeStatement)
                    return new("dml", from, end);
                // TIME and IO write messages. XML and PROFILE can add result sets, including
                // when combined with a message-only option, so never match those by position.
                if (statement is SetStatisticsStatement { Options: SetStatisticsOptions.IO or SetStatisticsOptions.Time
                    or (SetStatisticsOptions.IO | SetStatisticsOptions.Time) } statistics)
                {
                    if (projections.Count == 0) continue;
                    if (statistics.IsOn || projections[^1].Batch != b + 1) return null;
                    resettingStatistics = true;
                    continue;
                }
                if (resettingStatistics) return null;
                if (projections.Count == 0 && (statement is PredicateSetStatement { Options: SetOptions.NoCount }
                    || statement is DeclareVariableStatement declaration && declaration.Declarations.All(d =>
                        d.DataType is SqlDataTypeReference && d.Value is null or Literal))) continue;
                if (statement is not SelectStatement { QueryExpression: QuerySpecification { ForClause: null } select }
                    || ResultNames.Classify(statement) is not (StatementClass.One, var width, _)) return null;
                if (single) return new("select", from, end, width);
                if (width is not (> 0 and <= MaxColumns) || projections.Count >= MaxParts
                    || select.SelectElements.Any(e => e is not SelectScalarExpression)) return null;
                var names = select.SelectElements.Cast<SelectScalarExpression>().Select(e =>
                {
                    // SqlDataReader returns an empty name for an unaliased COLLATE expression.
                    if (e.Expression is ColumnReferenceExpression { ColumnType: ColumnType.Regular, Collation: not null })
                        return e.ColumnName?.Value ?? string.Empty;
                    var parts = e.Expression is ColumnReferenceExpression { ColumnType: ColumnType.Regular } col
                        ? col.MultiPartIdentifier?.Identifiers : null;
                    return e.ColumnName?.Value ?? (parts is { Count: > 0 } ? parts[^1].Value : null);
                }).ToArray();
                projections.Add(new(from, end, b + 1, names, projections.Count));
            }
        }
        if (failedSelectOnly) return failedSelect ? new("session", 0, sql.Length) : null;
        // The result range ends at the final SELECT even if the batch switches statistics back off.
        return start is not null && projections.Count != 0
            ? new("batch", start.Value, projections[^1].End, Batches: batches.Count, Projections: [.. projections]) : null;
    }

    internal static RunStatement? GoogleScript(string sql, string project, string location, string parentId,
        long? reportedChildren, List<BigQueryChild>? children, bool complete, RunObservations? observations)
    {
        if (sql.Length > ResultNames.MaxParseChars) return null;
        try
        {
            var (script, stats) = GoogleSqlParser.ParseWithStats(sql, new(MaxNestingDepth: 64));
            if (stats.BudgetExhausted || script.HasErrors || script.HasUnparsedStatements || script.Statements.Count < 2) return null;
            var selects = new List<(GoogleSqlQueryStatement Statement, GoogleSqlSelectExpression Select)>();
            foreach (var statement in script.Statements)
            {
                if (selects.Count == 0 && statement is GoogleSqlDeclareStatement { DefaultExpression: null or GoogleSqlLiteralExpression }) continue;
                if (statement is not GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression { AsModifier: null } select } query
                    || selects.Count >= MaxParts || select.Items.Count is < 1 or > MaxColumns
                    || select.Items.Any(item => item is not GoogleSqlExpressionSelectItem)) return null;
                selects.Add((query, select));
            }
            if (selects.Count == 0) return null;
            var summary = new RunStatement("batch", script.Statements[0].Span.Start, selects[^1].Statement.Span.End);
            if (!complete || children is null || children.Count != reportedChildren || children.Count != selects.Count
                || observations?.Children.Count != children.Count) return summary;
            var frames = new Dictionary<(int Line, int Column), (string Id, int Index)>();
            foreach (var child in children)
            {
                if (child is not { Done: true, Error: null, StatementType: "SELECT", ScriptFrameCount: 1, InProcedure: false,
                    ScriptEvaluationKind: "STATEMENT", ScriptStartLine: int line, ScriptStartColumn: int column,
                    DmlAffected: null, Ddl: null } || child.Project != project || child.Location != location || child.Id == parentId
                    || !BigQueryJobLimits.IsJobId(child.Id) || !observations.Children.TryGetValue(child.Id, out var captured)
                    || captured.Child != child || !frames.TryAdd((line, column), (child.Id, captured.Index))) return summary;
            }
            var projections = new List<RunProjection>();
            foreach (var (statement, select) in selects)
            {
                if (!frames.Remove((select.SelectKeyword.Line, select.SelectKeyword.Column), out var frame)) return summary;
                var names = new List<string?>();
                foreach (var item in select.Items.Cast<GoogleSqlExpressionSelectItem>())
                {
                    var token = item.Alias?.Alias ?? item.Expression switch
                    {
                        GoogleSqlIdentifierExpression id when select.FromClause is not null => id.Identifier,
                        GoogleSqlMemberAccessExpression member => member.Member,
                        _ => null
                    };
                    var name = token is null ? null : Language.GoogleSqlQueryHints.Identifier(token);
                    if (token is not null && name is null) return summary;
                    names.Add(name);
                }
                projections.Add(new(statement.Span.Start, statement.Span.End, 1, [.. names], frame.Index, frame.Id));
            }
            return summary with { Projections = [.. projections] };
        }
        catch (Exception) { return null; } // Optional receipts must never change execution.
    }

    private static QueryRunPart[]? VerifiedParts(RunStatement run, List<ResultDescriptor> sets, bool schema,
        RunObservations? observed, bool google)
    {
        if (run.Projections is not { Length: > 0 and <= MaxParts } projections || projections.Length != sets.Count) return null;
        var parts = new List<QueryRunPart>();
        var ids = new HashSet<uint>();
        var used = new HashSet<int>();
        foreach (var p in projections)
        {
            if (p.Index < 0 || p.Index >= sets.Count || !used.Add(p.Index) || google != (p.JobId is not null)) return null;
            var set = sets[p.Index];
            if (set is not { Kind: "rows", State: "complete", Incomplete: false, Iteration: 1, ResultId: > 0 }
                || set.Index != p.Index || set.BatchNumber != p.Batch || !ids.Add(set.ResultId)
                || set.Columns.Count != p.Names.Length || p.Names.Where((name, i) => name is not null && name != set.Columns[i].Name).Any())
                return null;
            var columns = schema ? observed?.Columns.GetValueOrDefault(p.Index) : null;
            if (columns?.Length != set.Columns.Count || columns.Where((column, i) => column?.Ordinal != i + 1).Any()) columns = null;
            // Frames follow SQL order. The first-page report belongs to a child and its original grid index.
            var totalVerified = p.JobId is { } id && observed is not null && observed.Children.TryGetValue(id, out var child)
                && child.Index == p.Index ? VerifiedTotal(set, child.ReportedTotal) : null;
            parts.Add(new(p.Start, p.End, p.Index, p.Batch, set.Columns.Count, set.ResultId, columns, p.JobId, totalVerified));
        }
        return [.. parts];
    }
}
