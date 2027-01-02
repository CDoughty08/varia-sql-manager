using System.Globalization;
using System.IO;
using System.Text;
using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.BigQuery;
using Varia.Backend.MultiQuery;

namespace Varia.Backend.Language;

/// <summary>
/// QOL-02 static safety and Read-Only classifier for T-SQL (<see cref="TSql180Parser"/> full recursive AST walk +
/// <see cref="ReadOnlySqlValidator.InspectSubtree"/>) and BigQuery (<see cref="GoogleSqlScanner.ClassifySafety"/>).
/// Fail-closed: syntax errors, oversize/deeply-nested scripts, and <c>GO n</c> batch repetitions emit <c>unparsed</c>.
/// </summary>
internal static class StatementSafetyClassifier
{
    internal const int MaxScriptCharacters = 1_000_000;

    internal static async Task<ClassifySafetyResult> ClassifyAsync(ClassifySafetyArgs args, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var dialect = string.Equals(args.Dialect, Providers.BigQuery, StringComparison.OrdinalIgnoreCase)
            ? Providers.BigQuery
            : Providers.SqlServer;
        var baseLine = Math.Max(1, args.StartLine);

        if (dialect == Providers.BigQuery)
            return GoogleSqlScanner.ClassifySafety(args.Sql, baseLine, args.AllowDeclareInReadOnly);

        return await ClassifyTsqlAsync(args.Sql, baseLine, args.AllowDeclareInReadOnly, cancellationToken)
            .ConfigureAwait(false);
    }

    internal static async Task<IReadOnlyList<ReadOnlySqlViolation>> ValidateSqlServerReadOnlyAsync(
        string sql,
        int startLine,
        bool allowDeclareInReadOnly,
        CancellationToken cancellationToken)
    {
        var classified = await ClassifyTsqlAsync(sql, Math.Max(1, startLine), allowDeclareInReadOnly, cancellationToken)
            .ConfigureAwait(false);

        var violations = new List<ReadOnlySqlViolation>();
        foreach (var stmt in classified.Statements)
        {
            if (stmt.ReadOnlyAllowed) continue;
            var msg = stmt.ReadOnlyReason ?? $"{stmt.Kind} is not allowed while Read-Only mode is enabled.";
            violations.Add(new ReadOnlySqlViolation(
                stmt.StartLine,
                Math.Max(1, stmt.StartColumn),
                Math.Max(stmt.StartLine, stmt.EndLine),
                Math.Max(1, stmt.EndColumn),
                stmt.Kind,
                $"Line {stmt.StartLine.ToString(CultureInfo.InvariantCulture)}: {msg}"));
        }
        return violations;
    }

    private static async Task<ClassifySafetyResult> ClassifyTsqlAsync(
        string sql,
        int baseLine,
        bool allowDeclareInReadOnly,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(sql))
            return new ClassifySafetyResult(Providers.SqlServer, [], HasSyntaxErrors: false, ReadOnlySafe: true);

        if (sql.Length > MaxScriptCharacters)
        {
            var msg = $"Script exceeds the {MaxScriptCharacters.ToString("N0", CultureInfo.InvariantCulture)}-character safety analysis limit.";
            return FinalizeSafetyResult(Providers.SqlServer, [
                new ClassifiedStatement("unparsed", "Script", baseLine, 1, baseLine, 1, 1, TempOnly: false, ReadOnlyAllowed: false, Summary: msg, ReadOnlyReason: msg)
            ], hasSyntaxErrors: true);
        }

        List<SqlBatch> batches;
        try
        {
            batches = SqlScript.Parse(sql, baseLine);
        }
        catch (Exception ex) when (ex is ArgumentException or RequestException)
        {
            var msg = ex.Message;
            return FinalizeSafetyResult(Providers.SqlServer, [
                new ClassifiedStatement("unparsed", "Batch Syntax Error", baseLine, 1, baseLine, 1, 1, TempOnly: false, ReadOnlyAllowed: false, Summary: msg, ReadOnlyReason: msg)
            ], hasSyntaxErrors: true);
        }

        if (batches.Count == 0)
            return new ClassifySafetyResult(Providers.SqlServer, [], HasSyntaxErrors: false, ReadOnlySafe: true);

        return await ResultNames.OnParseThreadAsync(() => ClassifyTsqlBatches(batches, baseLine, allowDeclareInReadOnly, cancellationToken))
            .WaitAsync(cancellationToken)
            .ConfigureAwait(false);
    }

    private static ClassifySafetyResult ClassifyTsqlBatches(
        IReadOnlyList<SqlBatch> batches,
        int baseLine,
        bool allowDeclareInReadOnly,
        CancellationToken cancellationToken)
    {
        var results = new List<ClassifiedStatement>();
        var hasSyntaxErrors = false;
        var parser = new TSql180Parser(initialQuotedIdentifiers: true);

        for (var b = 0; b < batches.Count; b++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var batch = batches[b];
            var batchNumber = b + 1;
            var batchFirstLine = baseLine + batch.StartLine - 1;

            if (batch.RepeatCount != 1)
            {
                hasSyntaxErrors = true;
                var msg = $"Batch repetition (GO {batch.RepeatCount.ToString(CultureInfo.InvariantCulture)}) cannot be statically verified.";
                results.Add(new ClassifiedStatement("unparsed", $"GO {batch.RepeatCount}", batchFirstLine, 1, batchFirstLine, 1, batchNumber,
                    TempOnly: false, ReadOnlyAllowed: false, Summary: msg, ReadOnlyReason: $"Batch repetition (GO {batch.RepeatCount}) is not allowed in Read-Only mode."));
                // Inspect the body once so repetition does not hide destructive statements from prompt policies.
            }

            if (batch.Sql.Length > ResultNames.MaxParseChars)
            {
                hasSyntaxErrors = true;
                var msg = $"Batch exceeds the {ResultNames.MaxParseChars.ToString("N0", CultureInfo.InvariantCulture)}-character parse limit.";
                results.Add(new ClassifiedStatement("unparsed", "Large Batch", batchFirstLine, 1, batchFirstLine, 1, batchNumber,
                    TempOnly: false, ReadOnlyAllowed: false, Summary: msg, ReadOnlyReason: msg));
                continue;
            }

            if (batch.ParenDepth > ResultNames.MaxParenDepth)
            {
                hasSyntaxErrors = true;
                var msg = $"Batch exceeds the maximum parenthesis nesting depth ({ResultNames.MaxParenDepth.ToString(CultureInfo.InvariantCulture)}).";
                results.Add(new ClassifiedStatement("unparsed", "Deeply Nested Batch", batchFirstLine, 1, batchFirstLine, 1, batchNumber,
                    TempOnly: false, ReadOnlyAllowed: false, Summary: msg, ReadOnlyReason: msg));
                continue;
            }

            if (string.IsNullOrWhiteSpace(batch.Sql))
                continue;

            TSqlFragment fragment;
            IList<ParseError> parseErrors;
            using (var reader = new StringReader(batch.Sql))
                fragment = parser.Parse(reader, out parseErrors);

            if (parseErrors.Count > 0)
            {
                hasSyntaxErrors = true;
                foreach (var err in parseErrors)
                {
                    var line = batchFirstLine + Math.Max(1, err.Line) - 1;
                    var col = Math.Max(1, err.Column);
                    results.Add(new ClassifiedStatement("unparsed", "Syntax Error", line, col, line, col, batchNumber,
                        TempOnly: false, ReadOnlyAllowed: false, Summary: err.Message, ReadOnlyReason: $"Syntax error: {err.Message}"));
                }
            }

            if (fragment is TSqlScript script)
            {
                foreach (var parsedBatch in script.Batches)
                {
                    foreach (var stmt in parsedBatch.Statements)
                    {
                        ClassifyStatementRecursive(stmt, batchFirstLine, batchNumber, allowDeclareInReadOnly, results);
                    }
                }
            }
        }

        return FinalizeSafetyResult(Providers.SqlServer, results, hasSyntaxErrors);
    }

    private static void ClassifyStatementRecursive(
        TSqlStatement stmt,
        int batchFirstLine,
        int batchNumber,
        bool allowDeclareInReadOnly,
        List<ClassifiedStatement> results)
    {
        var (startLine, startCol, endLine, endCol) = SpanOf(stmt, batchFirstLine);
        var subtreeViolations = ReadOnlySqlValidator.InspectSubtree(stmt, batchFirstLine);

        // Control-flow wrappers: emit wrapper entry (not Read-Only allowed) AND recurse into child statements
        // so nested destructive DDL / unscoped DML / EXEC inside IF/BEGIN/TRY/WHILE are always surfaced.
        if (stmt is BeginEndBlockStatement block)
        {
            results.Add(new ClassifiedStatement("otherWrite", "BEGIN ... END", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false, Summary: "BEGIN ... END block",
                ReadOnlyReason: "BEGIN ... END block is not allowed in Read-Only mode."));
            if (block.StatementList is not null)
            {
                foreach (var inner in block.StatementList.Statements)
                    ClassifyStatementRecursive(inner, batchFirstLine, batchNumber, allowDeclareInReadOnly, results);
            }
            return;
        }

        if (stmt is IfStatement ifStmt)
        {
            var hasDynamic = HasDynamicSubtreeViolation(subtreeViolations);
            results.Add(new ClassifiedStatement(hasDynamic ? "dynamicSql" : "otherWrite", "IF", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false, Summary: hasDynamic ? "IF condition with dynamic/remote access" : "IF conditional block",
                ReadOnlyReason: "IF conditional block is not allowed in Read-Only mode."));
            if (ifStmt.ThenStatement is not null)
                ClassifyStatementRecursive(ifStmt.ThenStatement, batchFirstLine, batchNumber, allowDeclareInReadOnly, results);
            if (ifStmt.ElseStatement is not null)
                ClassifyStatementRecursive(ifStmt.ElseStatement, batchFirstLine, batchNumber, allowDeclareInReadOnly, results);
            return;
        }

        if (stmt is WhileStatement whileStmt)
        {
            var hasDynamic = HasDynamicSubtreeViolation(subtreeViolations);
            results.Add(new ClassifiedStatement(hasDynamic ? "dynamicSql" : "otherWrite", "WHILE", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false, Summary: hasDynamic ? "WHILE loop with dynamic/remote access" : "WHILE loop",
                ReadOnlyReason: "WHILE loop is not allowed in Read-Only mode."));
            if (whileStmt.Statement is not null)
                ClassifyStatementRecursive(whileStmt.Statement, batchFirstLine, batchNumber, allowDeclareInReadOnly, results);
            return;
        }

        if (stmt is TryCatchStatement tryCatch)
        {
            results.Add(new ClassifiedStatement("otherWrite", "BEGIN TRY ... CATCH", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false, Summary: "TRY ... CATCH block",
                ReadOnlyReason: "TRY ... CATCH block is not allowed in Read-Only mode."));
            if (tryCatch.TryStatements is not null)
            {
                foreach (var inner in tryCatch.TryStatements.Statements)
                    ClassifyStatementRecursive(inner, batchFirstLine, batchNumber, allowDeclareInReadOnly, results);
            }
            if (tryCatch.CatchStatements is not null)
            {
                foreach (var inner in tryCatch.CatchStatements.Statements)
                    ClassifyStatementRecursive(inner, batchFirstLine, batchNumber, allowDeclareInReadOnly, results);
            }
            return;
        }

        // A remote source must not hide a permanent SELECT INTO from destructive-DDL-only policies.
        if (stmt is SelectStatement { Into: { } into })
        {
            var target = FormatSchemaObject(into);
            var isLocalTemp = IsLocalTempName(target);
            if (!isLocalTemp || subtreeViolations.Count == 0)
            {
                results.Add(new ClassifiedStatement("destructiveDdl", "SELECT ... INTO", startLine, startCol, endLine, endCol, batchNumber,
                    TempOnly: isLocalTemp, ReadOnlyAllowed: false,
                    Summary: $"SELECT ... INTO {target}", TargetName: target,
                    ReadOnlyReason: "SELECT ... INTO creates a table and is not allowed in Read-Only mode."));
            }
            if (subtreeViolations.Count == 0) return;
        }

        results.Add(ClassifyAtomicTsqlStatement(stmt, batchNumber, allowDeclareInReadOnly, startLine, startCol, endLine, endCol, subtreeViolations));
        if (subtreeViolations.Any(v => v.Keyword == "DML_TABLE_SOURCE"))
            stmt.Accept(new ComposedWriteVisitor(batchFirstLine, batchNumber, allowDeclareInReadOnly, results));
    }

    // INSERT ... SELECT FROM (DELETE ... OUTPUT ...) writes both tables. Classify the source independently
    // so a scoped INSERT cannot conceal an unscoped DELETE, UPDATE or MERGE.
    private sealed class ComposedWriteVisitor(
        int batchFirstLine, int batchNumber, bool allowDeclareInReadOnly, List<ClassifiedStatement> results) : TSqlFragmentVisitor
    {
        public override void Visit(DataModificationTableReference node)
        {
            if (node.DataModificationSpecification is not { } source) return;
            var (startLine, startCol, endLine, endCol) = SpanOf(source, batchFirstLine);
            results.Add(ClassifyAtomicTsqlStatement(source, batchNumber, allowDeclareInReadOnly, startLine, startCol, endLine, endCol,
                ReadOnlySqlValidator.InspectSubtree(source, batchFirstLine)));
        }
    }

    private static ClassifiedStatement ClassifyAtomicTsqlStatement(
        TSqlFragment stmt,
        int batchNumber,
        bool allowDeclareInReadOnly,
        int startLine,
        int startCol,
        int endLine,
        int endCol,
        IReadOnlyList<ReadOnlySqlViolation> subtreeViolations)
    {
        if (stmt is SelectStatement select)
        {
            if (subtreeViolations.Count > 0)
            {
                var first = subtreeViolations[0];
                var cat = IsDynamicKeyword(first.Keyword) ? "dynamicSql" : "otherWrite";
                return new ClassifiedStatement(cat, first.Keyword, startLine, startCol, endLine, endCol, batchNumber,
                    TempOnly: false, ReadOnlyAllowed: false,
                    Summary: first.Message,
                    TargetName: select.Into is null ? null : FormatSchemaObject(select.Into),
                    ReadOnlyReason: first.Message);
            }

            return new ClassifiedStatement("readOnly", "SELECT", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: true, Summary: "SELECT query");
        }

        if (stmt is SetTransactionIsolationLevelStatement)
        {
            return new ClassifiedStatement("readOnly", "SET TRANSACTION ISOLATION LEVEL", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: true, Summary: "SET TRANSACTION ISOLATION LEVEL");
        }

        if (stmt is PredicateSetStatement predSet)
        {
            var safe = IsSafePredicateSet(predSet.Options);
            return new ClassifiedStatement(safe ? "readOnly" : "otherWrite", "SET", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: safe,
                Summary: safe ? $"SET {predSet.Options}" : $"SET {predSet.Options} (restricted)",
                ReadOnlyReason: safe ? null : $"SET {predSet.Options} is not in the Read-Only safe-SET allowlist.");
        }

        if (stmt is SetRowCountStatement or SetOffsetsStatement or SetTextSizeStatement)
        {
            if (subtreeViolations.Count > 0)
            {
                var first = subtreeViolations[0];
                var cat = IsDynamicKeyword(first.Keyword) ? "dynamicSql" : "otherWrite";
                return new ClassifiedStatement(cat, first.Keyword, startLine, startCol, endLine, endCol, batchNumber,
                    TempOnly: false, ReadOnlyAllowed: false,
                    Summary: first.Message,
                    ReadOnlyReason: first.Message);
            }

            var kind = stmt switch
            {
                SetRowCountStatement => "SET ROWCOUNT",
                SetOffsetsStatement => "SET OFFSETS",
                _ => "SET TEXTSIZE"
            };
            return new ClassifiedStatement("readOnly", kind, startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: true, Summary: kind);
        }

        if (stmt is SetStatisticsStatement)
        {
            return new ClassifiedStatement("readOnly", "SET STATISTICS", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: true, Summary: "SET STATISTICS");
        }

        if (stmt is SetCommandStatement setCmd)
        {
            if (subtreeViolations.Count > 0)
            {
                var first = subtreeViolations[0];
                var cat = IsDynamicKeyword(first.Keyword) ? "dynamicSql" : "otherWrite";
                return new ClassifiedStatement(cat, first.Keyword, startLine, startCol, endLine, endCol, batchNumber,
                    TempOnly: false, ReadOnlyAllowed: false,
                    Summary: first.Message,
                    ReadOnlyReason: first.Message);
            }

            var safe = IsSafeSetCommand(setCmd);
            var labels = setCmd.Commands.Select(c => c switch
            {
                GeneralSetCommand { CommandType: GeneralSetCommandType.ContextInfo } => "CONTEXT_INFO",
                GeneralSetCommand g => g.CommandType.ToString().ToUpperInvariant(),
                SetFipsFlaggerCommand => "FIPS_FLAGGER",
                _ => "OPTION"
            });
            var label = $"SET {string.Join(", ", labels)}";
            return new ClassifiedStatement(safe ? "readOnly" : "otherWrite", label, startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: safe,
                Summary: label,
                ReadOnlyReason: safe ? null : $"{label} is not allowed in Read-Only mode.");
        }

        if (stmt is DeclareVariableStatement)
        {
            var clean = subtreeViolations.Count == 0;
            var allowed = allowDeclareInReadOnly && clean;
            var reason = !clean ? subtreeViolations[0].Message
                : allowDeclareInReadOnly ? null
                : "DECLARE is blocked in strict Read-Only mode (enable \"Allow local DECLARE variables in Read-Only mode\" to permit it).";
            return new ClassifiedStatement("otherWrite", "DECLARE", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: true, ReadOnlyAllowed: allowed,
                Summary: "DECLARE local variable",
                ReadOnlyReason: reason);
        }

        if (stmt is DeclareTableVariableStatement)
        {
            var clean = subtreeViolations.Count == 0;
            var allowed = allowDeclareInReadOnly && clean;
            var reason = !clean ? subtreeViolations[0].Message
                : allowDeclareInReadOnly ? null
                : "DECLARE table variable is blocked in strict Read-Only mode (enable \"Allow local DECLARE variables in Read-Only mode\" to permit it).";
            return new ClassifiedStatement("otherWrite", "DECLARE @table", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: true, ReadOnlyAllowed: allowed,
                Summary: "DECLARE table variable",
                ReadOnlyReason: reason);
        }

        if (stmt is SetVariableStatement setVar)
        {
            if (setVar.CursorDefinition is not null)
            {
                return new ClassifiedStatement("otherWrite", "SET @cursor", startLine, startCol, endLine, endCol, batchNumber,
                    TempOnly: false, ReadOnlyAllowed: false,
                    Summary: "SET cursor variable",
                    ReadOnlyReason: "SET @cursor = CURSOR is not allowed in Read-Only mode.");
            }

            var clean = subtreeViolations.Count == 0;
            var allowed = allowDeclareInReadOnly && clean;
            var reason = !clean ? subtreeViolations[0].Message
                : allowDeclareInReadOnly ? null
                : "SET @variable is blocked in strict Read-Only mode (enable \"Allow local DECLARE variables in Read-Only mode\" to permit it).";
            return new ClassifiedStatement("otherWrite", "SET @var", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: true, ReadOnlyAllowed: allowed,
                Summary: "SET local variable",
                ReadOnlyReason: reason);
        }

        var modification = stmt switch
        {
            DeleteStatement del => del.DeleteSpecification,
            UpdateStatement upd => upd.UpdateSpecification,
            MergeStatement merge => merge.MergeSpecification,
            InsertStatement ins => ins.InsertSpecification,
            _ => stmt as DataModificationSpecification
        };
        if (modification is DeleteSpecification delSpec)
        {
            var (targetName, isTemp) = ResolveTarget(delSpec.Target, delSpec.FromClause);
            var (outputTarget, outputTempOnly) = ResolveOutputIntoTarget(delSpec.OutputIntoClause);
            var hasDynamic = HasDynamicSubtreeViolation(subtreeViolations);
            var hasExtraSubtree = HasExtraSubtreeViolation(subtreeViolations);
            var noWhere = delSpec.WhereClause is null;
            var tautological = !noWhere && IsTautologicalSearchCondition(delSpec.WhereClause!.SearchCondition);
            var unscoped = noWhere || tautological;
            var cat = hasDynamic ? "dynamicSql" : unscoped ? "dmlUnscoped" : "dmlScoped";
            var kind = hasDynamic ? "DELETE (dynamic/remote)" : noWhere ? "DELETE (no WHERE)" : tautological ? "DELETE (tautological WHERE)" : "DELETE";
            var effectiveTarget = !outputTempOnly && !string.IsNullOrEmpty(outputTarget)
                ? (string.IsNullOrEmpty(targetName) ? outputTarget : $"{targetName} -> {outputTarget}")
                : targetName;
            var summary = noWhere ? $"DELETE FROM {effectiveTarget ?? "table"} without WHERE clause"
                : tautological ? $"DELETE FROM {effectiveTarget ?? "table"} with tautological WHERE clause"
                : $"DELETE FROM {effectiveTarget ?? "table"}";
            return new ClassifiedStatement(cat, kind, startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: isTemp && outputTempOnly && !hasExtraSubtree, ReadOnlyAllowed: false,
                Summary: summary, TargetName: effectiveTarget,
                ReadOnlyReason: "DELETE is not allowed in Read-Only mode.");
        }

        if (modification is UpdateSpecification updSpec)
        {
            var (targetName, isTemp) = ResolveTarget(updSpec.Target, updSpec.FromClause);
            var (outputTarget, outputTempOnly) = ResolveOutputIntoTarget(updSpec.OutputIntoClause);
            var hasDynamic = HasDynamicSubtreeViolation(subtreeViolations);
            var hasExtraSubtree = HasExtraSubtreeViolation(subtreeViolations);
            var noWhere = updSpec.WhereClause is null;
            var tautological = !noWhere && IsTautologicalSearchCondition(updSpec.WhereClause!.SearchCondition);
            var unscoped = noWhere || tautological;
            var cat = hasDynamic ? "dynamicSql" : unscoped ? "dmlUnscoped" : "dmlScoped";
            var kind = hasDynamic ? "UPDATE (dynamic/remote)" : noWhere ? "UPDATE (no WHERE)" : tautological ? "UPDATE (tautological WHERE)" : "UPDATE";
            var effectiveTarget = !outputTempOnly && !string.IsNullOrEmpty(outputTarget)
                ? (string.IsNullOrEmpty(targetName) ? outputTarget : $"{targetName} -> {outputTarget}")
                : targetName;
            var summary = noWhere ? $"UPDATE {effectiveTarget ?? "table"} without WHERE clause"
                : tautological ? $"UPDATE {effectiveTarget ?? "table"} with tautological WHERE clause"
                : $"UPDATE {effectiveTarget ?? "table"}";
            return new ClassifiedStatement(cat, kind, startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: isTemp && outputTempOnly && !hasExtraSubtree, ReadOnlyAllowed: false,
                Summary: summary, TargetName: effectiveTarget,
                ReadOnlyReason: "UPDATE is not allowed in Read-Only mode.");
        }

        if (modification is MergeSpecification mergeSpec)
        {
            var (targetName, isTemp) = ResolveTarget(mergeSpec.Target, null);
            var (outputTarget, outputTempOnly) = ResolveOutputIntoTarget(mergeSpec.OutputIntoClause);
            var hasDynamic = HasDynamicSubtreeViolation(subtreeViolations);
            var hasExtraSubtree = HasExtraSubtreeViolation(subtreeViolations);
            var hasUnscopedSourceDelete = mergeSpec.ActionClauses.Any(clause =>
                clause.Condition == MergeCondition.NotMatchedBySource
                && clause.Action is DeleteMergeAction
                && (clause.SearchCondition is null || IsTautologicalSearchCondition(clause.SearchCondition)));
            var cat = hasDynamic ? "dynamicSql" : hasUnscopedSourceDelete ? "dmlUnscoped" : "dmlScoped";
            var kind = hasDynamic ? "MERGE (dynamic/remote)"
                : hasUnscopedSourceDelete ? "MERGE (WHEN NOT MATCHED BY SOURCE THEN DELETE)"
                : "MERGE";
            var effectiveTarget = !outputTempOnly && !string.IsNullOrEmpty(outputTarget)
                ? (string.IsNullOrEmpty(targetName) ? outputTarget : $"{targetName} -> {outputTarget}")
                : targetName;
            var summary = hasUnscopedSourceDelete
                ? $"MERGE INTO {effectiveTarget ?? "table"} with WHEN NOT MATCHED BY SOURCE THEN DELETE"
                : $"MERGE INTO {effectiveTarget ?? "table"}";
            return new ClassifiedStatement(cat, kind, startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: isTemp && outputTempOnly && !hasExtraSubtree, ReadOnlyAllowed: false,
                Summary: summary, TargetName: effectiveTarget,
                ReadOnlyReason: "MERGE is not allowed in Read-Only mode.");
        }

        if (modification is InsertSpecification insSpec)
        {
            var (targetName, isTemp) = ResolveTarget(insSpec.Target, null);
            var (outputTarget, outputTempOnly) = ResolveOutputIntoTarget(insSpec.OutputIntoClause);
            // INSERT ... EXEC can run arbitrary SQL even when its rows are captured in a local temp table.
            var executesSql = insSpec.InsertSource is ExecuteInsertSource;
            var hasDynamic = executesSql || HasDynamicSubtreeViolation(subtreeViolations);
            var hasExtraSubtree = executesSql || HasExtraSubtreeViolation(subtreeViolations);
            var cat = hasDynamic ? "dynamicSql" : "dmlScoped";
            var kind = executesSql ? "INSERT ... EXEC" : hasDynamic ? "INSERT (dynamic/remote)" : "INSERT";
            var effectiveTarget = !outputTempOnly && !string.IsNullOrEmpty(outputTarget)
                ? (string.IsNullOrEmpty(targetName) ? outputTarget : $"{targetName} -> {outputTarget}")
                : targetName;
            return new ClassifiedStatement(cat, kind, startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: isTemp && outputTempOnly && !hasExtraSubtree, ReadOnlyAllowed: false,
                Summary: executesSql ? $"INSERT INTO {effectiveTarget ?? "table"} EXEC"
                    : effectiveTarget is null ? "INSERT statement" : $"INSERT INTO {effectiveTarget}",
                TargetName: effectiveTarget,
                ReadOnlyReason: "INSERT is not allowed in Read-Only mode.");
        }

        if (stmt is ExecuteStatement)
        {
            return new ClassifiedStatement("dynamicSql", "EXEC", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false,
                Summary: "EXEC / stored procedure call",
                ReadOnlyReason: "EXEC / stored procedure execution is not allowed in Read-Only mode.");
        }

        if (stmt is TruncateTableStatement trunc)
        {
            var target = FormatSchemaObject(trunc.TableName);
            var isLocalTemp = IsLocalTempName(target);
            return new ClassifiedStatement("destructiveDdl", "TRUNCATE TABLE", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: isLocalTemp, ReadOnlyAllowed: false,
                Summary: $"TRUNCATE TABLE {target}", TargetName: target,
                ReadOnlyReason: "TRUNCATE TABLE is not allowed in Read-Only mode.");
        }

        if (stmt is DropObjectsStatement dropObj)
        {
            var targets = dropObj.Objects.Select(FormatSchemaObject).Where(s => s.Length > 0).ToArray();
            var isLocalTemp = stmt is DropTableStatement && targets.Length > 0 && targets.All(IsLocalTempName);
            var kind = FormatDropKind(stmt.GetType().Name);
            var targetStr = targets.Length > 0 ? string.Join(", ", targets) : null;
            return new ClassifiedStatement("destructiveDdl", kind, startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: isLocalTemp, ReadOnlyAllowed: false,
                Summary: targetStr is null ? kind : $"{kind} {targetStr}",
                TargetName: targetStr,
                ReadOnlyReason: $"{kind} is not allowed in Read-Only mode.");
        }

        if (stmt is DropDatabaseStatement dropDb)
        {
            var names = string.Join(", ", dropDb.Databases.Select(d => d.Value));
            return new ClassifiedStatement("destructiveDdl", "DROP DATABASE", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false,
                Summary: string.IsNullOrEmpty(names) ? "DROP DATABASE" : $"DROP DATABASE {names}",
                TargetName: string.IsNullOrEmpty(names) ? null : names,
                ReadOnlyReason: "DROP DATABASE is not allowed in Read-Only mode.");
        }

        if (stmt is DropUnownedObjectStatement || stmt.GetType().Name.StartsWith("Drop", StringComparison.Ordinal))
        {
            var kind = FormatDropKind(stmt.GetType().Name);
            return new ClassifiedStatement("destructiveDdl", kind, startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false,
                Summary: kind,
                ReadOnlyReason: $"{kind} is not allowed in Read-Only mode.");
        }

        if (stmt is AlterTableDropTableElementStatement alterDrop)
        {
            var target = FormatSchemaObject(alterDrop.SchemaObjectName);
            var isLocalTemp = IsLocalTempName(target);
            var operation = alterDrop.AlterTableDropTableElements.FirstOrDefault()?.TableElementType switch
            {
                TableElementType.Column => "DROP COLUMN",
                TableElementType.Constraint => "DROP CONSTRAINT",
                TableElementType.Index => "DROP INDEX",
                TableElementType.Period => "DROP PERIOD",
                _ => "DROP"
            };
            var kind = $"ALTER TABLE {operation}";
            return new ClassifiedStatement("destructiveDdl", kind, startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: isLocalTemp, ReadOnlyAllowed: false,
                Summary: $"ALTER TABLE {target} {operation}", TargetName: target,
                ReadOnlyReason: $"{kind} is not allowed in Read-Only mode.");
        }

        if (stmt is AlterTableSwitchStatement alterSwitch)
        {
            var target = FormatSchemaObject(alterSwitch.SchemaObjectName);
            var kind = alterSwitch.SourcePartitionNumber is null ? "ALTER TABLE SWITCH TO" : "ALTER TABLE SWITCH PARTITION";
            return new ClassifiedStatement("destructiveDdl", kind, startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false,
                Summary: $"ALTER TABLE {target} SWITCH", TargetName: target,
                ReadOnlyReason: $"{kind} is not allowed in Read-Only mode.");
        }

        if (stmt is AlterDatabaseStatement || stmt.GetType().Name.StartsWith("AlterDatabase", StringComparison.Ordinal))
        {
            return new ClassifiedStatement("destructiveDdl", "ALTER DATABASE", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false,
                Summary: "ALTER DATABASE",
                ReadOnlyReason: "ALTER DATABASE is not allowed in Read-Only mode.");
        }

        if (stmt is RestoreStatement or RestoreMasterKeyStatement)
        {
            return new ClassifiedStatement("destructiveDdl", "RESTORE", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false,
                Summary: "RESTORE",
                ReadOnlyReason: "RESTORE is not allowed in Read-Only mode.");
        }

        if (stmt is DbccStatement)
        {
            return new ClassifiedStatement("destructiveDdl", "DBCC", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false,
                Summary: "DBCC command",
                ReadOnlyReason: "DBCC is not allowed in Read-Only mode.");
        }

        if (stmt is ShutdownStatement)
        {
            return new ClassifiedStatement("destructiveDdl", "SHUTDOWN", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false,
                Summary: "SHUTDOWN",
                ReadOnlyReason: "SHUTDOWN is not allowed in Read-Only mode.");
        }

        if (stmt is KillStatement)
        {
            return new ClassifiedStatement("destructiveDdl", "KILL", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false,
                Summary: "KILL session/job",
                ReadOnlyReason: "KILL is not allowed in Read-Only mode.");
        }

        // Remaining valid T-SQL statements (CREATE, non-destructive ALTER, USE, PRINT, transactions, GRANT/REVOKE, etc.)
        var otherKind = FormatStatementType(stmt);
        var tempCreate = stmt is CreateTableStatement createTbl && IsLocalTempName(FormatSchemaObject(createTbl.SchemaObjectName));
        var hasDynamicNested = HasDynamicSubtreeViolation(subtreeViolations);
        return new ClassifiedStatement(hasDynamicNested ? "dynamicSql" : "otherWrite", otherKind, startLine, startCol, endLine, endCol, batchNumber,
            TempOnly: tempCreate, ReadOnlyAllowed: false,
            Summary: otherKind,
            ReadOnlyReason: $"{otherKind} is not allowed in Read-Only mode.");
    }

    private static bool IsSafePredicateSet(SetOptions options)
    {
        const SetOptions safeMask =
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
            SetOptions.ShowPlanAll |
            SetOptions.ShowPlanText |
            SetOptions.ShowPlanXml |
            SetOptions.NoExec |
            SetOptions.ParseOnly |
            SetOptions.ForcePlan |
            SetOptions.FmtOnly;
        return options != SetOptions.None && (options & ~safeMask) == 0;
    }

    private static bool IsSafeSetCommand(SetCommandStatement stmt)
    {
        if (stmt.Commands.Count == 0) return false;
        foreach (var cmd in stmt.Commands)
        {
            if (cmd is not GeneralSetCommand gen || gen.CommandType is not (
                GeneralSetCommandType.DateFormat or
                GeneralSetCommandType.DateFirst or
                GeneralSetCommandType.DeadlockPriority or
                GeneralSetCommandType.Language or
                GeneralSetCommandType.LockTimeout or
                GeneralSetCommandType.QueryGovernorCostLimit))
            {
                return false;
            }
        }
        return true;
    }

    private static (string? TargetName, bool IsTemp) ResolveTarget(TableReference? target, FromClause? fromClause)
    {
        switch (target)
        {
            case NamedTableReference named:
            {
                var name = FormatSchemaObject(named.SchemaObject);
                // If DML wrote `DELETE u FROM #temp u`, target is NamedTableReference("u") matching an alias in FromClause!
                if (named.SchemaObject.Identifiers.Count == 1 && fromClause is not null)
                {
                    var aliasName = named.SchemaObject.BaseIdentifier.Value;
                    var resolved = FindAliasInFrom(fromClause.TableReferences, aliasName);
                    if (resolved is not null)
                        return resolved.Value;
                }
                return (name, IsLocalTempName(name));
            }
            case VariableTableReference varTable:
            {
                var name = varTable.Variable?.Name ?? "@table";
                return (name, true);
            }
            default:
                return (null, false);
        }
    }

    private static (string? TargetName, bool IsTemp)? FindAliasInFrom(IList<TableReference> refs, string alias)
    {
        foreach (var tr in refs)
        {
            switch (tr)
            {
                case NamedTableReference named when string.Equals(named.Alias?.Value, alias, StringComparison.OrdinalIgnoreCase):
                {
                    var name = FormatSchemaObject(named.SchemaObject);
                    return (name, IsLocalTempName(name));
                }
                case VariableTableReference varTbl when string.Equals(varTbl.Alias?.Value, alias, StringComparison.OrdinalIgnoreCase):
                    return (varTbl.Variable?.Name ?? "@table", true);
                case JoinTableReference join:
                {
                    var left = FindAliasInFrom([join.FirstTableReference], alias);
                    if (left is not null) return left;
                    var right = FindAliasInFrom([join.SecondTableReference], alias);
                    if (right is not null) return right;
                    break;
                }
                case JoinParenthesisTableReference paren when paren.Join is not null:
                {
                    var nested = FindAliasInFrom([paren.Join], alias);
                    if (nested is not null) return nested;
                    break;
                }
            }
        }
        return null;
    }

    private static bool IsLocalTempName(string? name) =>
        !string.IsNullOrEmpty(name) && name.StartsWith('#') && !name.StartsWith("##", StringComparison.Ordinal);

    private static string FormatSchemaObject(SchemaObjectName? name)
    {
        if (name is null || name.Identifiers.Count == 0) return "";
        return string.Join('.', name.Identifiers.Select(id => id.Value));
    }

    private static (string? TargetName, bool IsTemp) ResolveOutputIntoTarget(OutputIntoClause? outputInto)
    {
        if (outputInto?.IntoTable is null)
            return (null, true);
        return ResolveTarget(outputInto.IntoTable, null);
    }

    private static bool IsTautologicalSearchCondition(BooleanExpression? expr)
    {
        while (expr is BooleanParenthesisExpression paren)
            expr = paren.Expression;

        switch (expr)
        {
            case BooleanBinaryExpression bin when bin.BinaryExpressionType == BooleanBinaryExpressionType.Or:
                return IsTautologicalSearchCondition(bin.FirstExpression) || IsTautologicalSearchCondition(bin.SecondExpression);
            case BooleanBinaryExpression bin when bin.BinaryExpressionType == BooleanBinaryExpressionType.And:
                return IsTautologicalSearchCondition(bin.FirstExpression) && IsTautologicalSearchCondition(bin.SecondExpression);
            case BooleanNotExpression not:
                return IsContradictionSearchCondition(not.Expression);
            case BooleanComparisonExpression cmp:
                return TryEvalConstantComparison(cmp, out var result) && result;
            case BooleanIsNullExpression isNull:
                return TryEvalConstantIsNull(isNull, out var nullResult) && nullResult;
            default:
                return false;
        }
    }

    private static bool IsContradictionSearchCondition(BooleanExpression? expr)
    {
        while (expr is BooleanParenthesisExpression paren)
            expr = paren.Expression;

        switch (expr)
        {
            case BooleanBinaryExpression bin when bin.BinaryExpressionType == BooleanBinaryExpressionType.And:
                return IsContradictionSearchCondition(bin.FirstExpression) || IsContradictionSearchCondition(bin.SecondExpression);
            case BooleanBinaryExpression bin when bin.BinaryExpressionType == BooleanBinaryExpressionType.Or:
                return IsContradictionSearchCondition(bin.FirstExpression) && IsContradictionSearchCondition(bin.SecondExpression);
            case BooleanNotExpression not:
                return IsTautologicalSearchCondition(not.Expression);
            case BooleanComparisonExpression cmp:
                return TryEvalConstantComparison(cmp, out var result) && !result;
            case BooleanIsNullExpression isNull:
                return TryEvalConstantIsNull(isNull, out var nullResult) && !nullResult;
            default:
                return false;
        }
    }

    private static bool TryEvalConstantIsNull(BooleanIsNullExpression isNull, out bool result)
    {
        result = false;
        var expr = isNull.Expression;
        while (expr is ParenthesisExpression p)
            expr = p.Expression;

        if (expr is NullLiteral)
        {
            result = !isNull.IsNot;
            return true;
        }

        if (TryEvalLiteral(expr, out _))
        {
            result = isNull.IsNot;
            return true;
        }

        return false;
    }

    private static bool TryEvalConstantComparison(BooleanComparisonExpression cmp, out bool result)
    {
        result = false;
        if (!TryEvalLiteral(cmp.FirstExpression, out var left) || !TryEvalLiteral(cmp.SecondExpression, out var right))
            return false;

        switch (cmp.ComparisonType)
        {
            case BooleanComparisonType.Equals:
                result = EqualsConstant(left, right);
                return true;
            case BooleanComparisonType.NotEqualToBrackets:
            case BooleanComparisonType.NotEqualToExclamation:
                result = !EqualsConstant(left, right);
                return true;
            case BooleanComparisonType.LessThan:
                if (!TryCompareConstant(left, right, out var lt)) return false;
                result = lt < 0;
                return true;
            case BooleanComparisonType.LessThanOrEqualTo:
                if (!TryCompareConstant(left, right, out var le)) return false;
                result = le <= 0;
                return true;
            case BooleanComparisonType.GreaterThan:
                if (!TryCompareConstant(left, right, out var gt)) return false;
                result = gt > 0;
                return true;
            case BooleanComparisonType.GreaterThanOrEqualTo:
                if (!TryCompareConstant(left, right, out var ge)) return false;
                result = ge >= 0;
                return true;
            default:
                return false;
        }
    }

    private static bool TryCompareConstant(object left, object right, out int cmp)
    {
        cmp = 0;
        if (left is decimal ld && right is decimal rd)
        {
            cmp = ld.CompareTo(rd);
            return true;
        }
        if (left is string ls && right is string rs)
        {
            cmp = string.CompareOrdinal(ls, rs);
            return true;
        }
        return false;
    }

    private static bool EqualsConstant(object left, object right)
    {
        if (left is decimal ld && right is decimal rd) return ld == rd;
        if (left is string ls && right is string rs) return string.Equals(ls, rs, StringComparison.Ordinal);
        return false;
    }

    private static bool TryEvalLiteral(ScalarExpression? expr, out object value)
    {
        value = null!;
        while (expr is ParenthesisExpression p)
            expr = p.Expression;

        switch (expr)
        {
            case IntegerLiteral intLit when decimal.TryParse(intLit.Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var iv):
                value = iv;
                return true;
            case NumericLiteral numLit when decimal.TryParse(numLit.Value, NumberStyles.Number, CultureInfo.InvariantCulture, out var nv):
                value = nv;
                return true;
            case StringLiteral strLit:
                value = strLit.Value;
                return true;
            case UnaryExpression unary when unary.UnaryExpressionType == UnaryExpressionType.Negative && TryEvalLiteral(unary.Expression, out var negInner) && negInner is decimal nd:
                value = -nd;
                return true;
            case UnaryExpression unary when unary.UnaryExpressionType == UnaryExpressionType.Positive && TryEvalLiteral(unary.Expression, out var posInner) && posInner is decimal pd:
                value = pd;
                return true;
            default:
                return false;
        }
    }

    private static bool HasDynamicSubtreeViolation(IReadOnlyList<ReadOnlySqlViolation> violations) =>
        violations.Any(v => IsDynamicKeyword(v.Keyword));

    private static bool HasExtraSubtreeViolation(IReadOnlyList<ReadOnlySqlViolation> violations) =>
        violations.Any(v => !string.Equals(v.Keyword, "DML", StringComparison.Ordinal));

    private static bool IsDynamicKeyword(string keyword) =>
        keyword.Contains("OPENROWSET", StringComparison.OrdinalIgnoreCase)
        || keyword.Contains("OPENDATASOURCE", StringComparison.OrdinalIgnoreCase)
        || keyword.Contains("OPENQUERY", StringComparison.OrdinalIgnoreCase)
        || keyword.Contains("OPENXML", StringComparison.OrdinalIgnoreCase);

    private static string FormatDropKind(string typeName)
    {
        if (typeName.EndsWith("Statement", StringComparison.Ordinal))
            typeName = typeName[..^"Statement".Length];
        if (typeName.StartsWith("Drop", StringComparison.Ordinal) && typeName.Length > 4)
            return "DROP " + StatementWords(typeName[4..]);
        return "DROP";
    }

    private static string FormatStatementType(TSqlFragment stmt)
    {
        // Use parsed options so the label includes only SQL keywords, never names or literal values.
        switch (stmt)
        {
            case EnableDisableTriggerStatement trigger:
                return trigger.TriggerEnforcement == TriggerEnforcement.Enable ? "ENABLE TRIGGER" : "DISABLE TRIGGER";
            case AlterTableAddTableElementStatement: return "ALTER TABLE ADD";
            case AlterTableConstraintModificationStatement constraint:
                return constraint.ConstraintEnforcement == ConstraintEnforcement.Check
                    ? "ALTER TABLE CHECK CONSTRAINT" : "ALTER TABLE NOCHECK CONSTRAINT";
            case AlterTableTriggerModificationStatement toggle:
                return toggle.TriggerEnforcement == TriggerEnforcement.Enable
                    ? "ALTER TABLE ENABLE TRIGGER" : "ALTER TABLE DISABLE TRIGGER";
            case AlterLoginEnableDisableStatement login: return login.IsEnable ? "ALTER LOGIN ENABLE" : "ALTER LOGIN DISABLE";
            case CreateColumnStoreIndexStatement index:
                return index.Clustered switch
                {
                    true => "CREATE CLUSTERED COLUMNSTORE INDEX",
                    false => "CREATE NONCLUSTERED COLUMNSTORE INDEX",
                    null => "CREATE COLUMNSTORE INDEX"
                };
            case WaitForStatement wait:
                return wait.WaitForOption switch
                {
                    WaitForOption.Delay => "WAITFOR DELAY",
                    WaitForOption.Time => "WAITFOR TIME",
                    _ => "WAITFOR"
                };
            case WriteTextStatement: return "WRITETEXT";
            case ReadTextStatement: return "READTEXT";
            case UpdateTextStatement: return "UPDATETEXT";
            case SetIdentityInsertStatement: return "SET IDENTITY_INSERT";
        }
        var name = stmt.GetType().Name;
        return StatementWords(name.EndsWith("Statement", StringComparison.Ordinal) ? name[..^"Statement".Length] : name);
    }

    // Use only parser type names for display. Keep SQL acronyms together and spell FULLTEXT as one keyword.
    private static string StatementWords(string name)
    {
        name = name.Replace("FullText", "Fulltext", StringComparison.Ordinal);
        var words = new StringBuilder(name.Length);
        for (var i = 0; i < name.Length; i++)
        {
            if (i > 0 && char.IsUpper(name[i]) && (char.IsLower(name[i - 1]) || (i + 1 < name.Length && char.IsLower(name[i + 1]))))
                words.Append(' ');
            words.Append(char.ToUpperInvariant(name[i]));
        }
        return words.ToString();
    }

    private static (int StartLine, int StartColumn, int EndLine, int EndColumn) SpanOf(TSqlFragment fragment, int batchFirstLine)
    {
        var tokens = fragment.ScriptTokenStream;
        if (tokens is null || fragment.FirstTokenIndex < 0 || fragment.LastTokenIndex < fragment.FirstTokenIndex || fragment.LastTokenIndex >= tokens.Count)
        {
            var line = batchFirstLine + Math.Max(1, fragment.StartLine) - 1;
            var col = Math.Max(1, fragment.StartColumn);
            return (line, col, line, col);
        }

        var first = tokens[fragment.FirstTokenIndex];
        var last = tokens[fragment.LastTokenIndex];
        var startLine = batchFirstLine + Math.Max(1, first.Line) - 1;
        var startCol = Math.Max(1, first.Column);
        var lastText = last.Text ?? "";
        var endLine = batchFirstLine + Math.Max(1, last.Line) - 1;
        var endCol = Math.Max(1, last.Column + lastText.Length);
        return (startLine, startCol, endLine, endCol);
    }

    internal const int MaxResultStatements = 100_000;
    private const int MaxKindChars = 128;
    private const int MaxSummaryChars = 1024;
    private const int MaxTargetNameChars = 256;

    internal static ClassifySafetyResult FinalizeSafetyResult(
        string dialect,
        IReadOnlyList<ClassifiedStatement> raw,
        bool hasSyntaxErrors)
    {
        var bounded = new List<ClassifiedStatement>(Math.Min(raw.Count, MaxResultStatements));
        var limit = raw.Count > MaxResultStatements ? MaxResultStatements - 1 : raw.Count;
        for (var i = 0; i < limit; i++)
        {
            var s = raw[i];
            bounded.Add(new ClassifiedStatement(
                s.Category,
                TruncateNonEmpty(s.Kind, MaxKindChars, "STATEMENT"),
                Math.Max(1, s.StartLine),
                Math.Max(1, s.StartColumn),
                Math.Max(1, s.EndLine),
                Math.Max(1, s.EndColumn),
                Math.Max(1, s.BatchNumber),
                s.TempOnly,
                s.ReadOnlyAllowed,
                TruncateNonEmpty(s.Summary, MaxSummaryChars, "SQL statement"),
                TruncateOptional(s.TargetName, MaxTargetNameChars),
                TruncateOptional(s.ReadOnlyReason, MaxSummaryChars)));
        }

        var truncated = raw.Count > MaxResultStatements;
        if (truncated)
        {
            hasSyntaxErrors = true;
            var msg = $"Script exceeds the {MaxResultStatements.ToString("N0", CultureInfo.InvariantCulture)}-statement IPC safety cap.";
            bounded.Add(new ClassifiedStatement(
                "unparsed",
                "Too Many Statements",
                bounded.Count > 0 ? bounded[^1].EndLine : 1,
                1,
                bounded.Count > 0 ? bounded[^1].EndLine : 1,
                1,
                bounded.Count > 0 ? bounded[^1].BatchNumber : 1,
                TempOnly: false,
                ReadOnlyAllowed: false,
                Summary: msg,
                ReadOnlyReason: msg));
        }

        var readOnlySafe = !hasSyntaxErrors && bounded.All(s => s.ReadOnlyAllowed);
        return new ClassifySafetyResult(dialect, bounded, hasSyntaxErrors, readOnlySafe);
    }

    private static string TruncateNonEmpty(string? value, int maxLength, string fallback)
    {
        if (string.IsNullOrWhiteSpace(value))
            return fallback;
        return value.Length <= maxLength ? value : value[..(maxLength - 3)] + "...";
    }

    private static string? TruncateOptional(string? value, int maxLength)
    {
        if (string.IsNullOrEmpty(value))
            return value;
        return value.Length <= maxLength ? value : value[..(maxLength - 3)] + "...";
    }
}
