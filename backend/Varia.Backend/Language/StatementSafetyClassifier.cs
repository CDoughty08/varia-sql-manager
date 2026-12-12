using System.Globalization;
using System.IO;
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
            return new ClassifySafetyResult(Providers.SqlServer, [
                new ClassifiedStatement("unparsed", "Script", baseLine, 1, baseLine, 1, 1, TempOnly: false, ReadOnlyAllowed: false, Summary: msg, ReadOnlyReason: msg)
            ], HasSyntaxErrors: true, ReadOnlySafe: false);
        }

        List<SqlBatch> batches;
        try
        {
            batches = SqlScript.Parse(sql, baseLine);
        }
        catch (Exception ex) when (ex is ArgumentException or RequestException)
        {
            var msg = ex.Message;
            return new ClassifySafetyResult(Providers.SqlServer, [
                new ClassifiedStatement("unparsed", "Batch Syntax Error", baseLine, 1, baseLine, 1, 1, TempOnly: false, ReadOnlyAllowed: false, Summary: msg, ReadOnlyReason: msg)
            ], HasSyntaxErrors: true, ReadOnlySafe: false);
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
                continue;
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

        var readOnlySafe = !hasSyntaxErrors && results.All(s => s.ReadOnlyAllowed);
        return new ClassifySafetyResult(Providers.SqlServer, results, hasSyntaxErrors, readOnlySafe);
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

        results.Add(ClassifyAtomicTsqlStatement(stmt, batchFirstLine, batchNumber, allowDeclareInReadOnly, startLine, startCol, endLine, endCol, subtreeViolations));
    }

    private static ClassifiedStatement ClassifyAtomicTsqlStatement(
        TSqlStatement stmt,
        int batchFirstLine,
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
            if (select.Into is not null)
            {
                var intoTarget = FormatSchemaObject(select.Into);
                var isLocalTemp = IsLocalTempName(intoTarget);
                return new ClassifiedStatement("destructiveDdl", "SELECT ... INTO", startLine, startCol, endLine, endCol, batchNumber,
                    TempOnly: isLocalTemp, ReadOnlyAllowed: false,
                    Summary: $"SELECT ... INTO {intoTarget}",
                    TargetName: intoTarget,
                    ReadOnlyReason: "SELECT ... INTO creates a table and is not allowed in Read-Only mode.");
            }

            if (subtreeViolations.Count > 0)
            {
                var first = subtreeViolations[0];
                var cat = IsDynamicKeyword(first.Keyword) ? "dynamicSql" : "otherWrite";
                return new ClassifiedStatement(cat, first.Keyword, startLine, startCol, endLine, endCol, batchNumber,
                    TempOnly: false, ReadOnlyAllowed: false,
                    Summary: first.Message,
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
            var safe = IsSafeSetCommand(setCmd);
            var labels = setCmd.Commands.Select(c => c is GeneralSetCommand g ? g.CommandType.ToString().ToUpperInvariant() : FormatStatementType(stmt));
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
            return new ClassifiedStatement("otherWrite", "DECLARE @table", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: true, ReadOnlyAllowed: allowDeclareInReadOnly && subtreeViolations.Count == 0,
                Summary: "DECLARE table variable",
                ReadOnlyReason: allowDeclareInReadOnly ? null : "DECLARE table variable is blocked in strict Read-Only mode.");
        }

        if (stmt is SetVariableStatement)
        {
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

        if (stmt is DeleteStatement del && del.DeleteSpecification is { } delSpec)
        {
            var (targetName, isTemp) = ResolveTarget(delSpec.Target, delSpec.FromClause);
            var noWhere = delSpec.WhereClause is null;
            var tautological = !noWhere && IsTautologicalSearchCondition(delSpec.WhereClause!.SearchCondition);
            var unscoped = noWhere || tautological;
            var kind = noWhere ? "DELETE (no WHERE)" : tautological ? "DELETE (tautological WHERE)" : "DELETE";
            var summary = noWhere ? $"DELETE FROM {targetName ?? "table"} without WHERE clause"
                : tautological ? $"DELETE FROM {targetName ?? "table"} with tautological WHERE clause"
                : $"DELETE FROM {targetName ?? "table"}";
            return new ClassifiedStatement(unscoped ? "dmlUnscoped" : "dmlScoped", kind, startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: isTemp, ReadOnlyAllowed: false,
                Summary: summary, TargetName: targetName,
                ReadOnlyReason: "DELETE is not allowed in Read-Only mode.");
        }

        if (stmt is UpdateStatement upd && upd.UpdateSpecification is { } updSpec)
        {
            var (targetName, isTemp) = ResolveTarget(updSpec.Target, updSpec.FromClause);
            var noWhere = updSpec.WhereClause is null;
            var tautological = !noWhere && IsTautologicalSearchCondition(updSpec.WhereClause!.SearchCondition);
            var unscoped = noWhere || tautological;
            var kind = noWhere ? "UPDATE (no WHERE)" : tautological ? "UPDATE (tautological WHERE)" : "UPDATE";
            var summary = noWhere ? $"UPDATE {targetName ?? "table"} without WHERE clause"
                : tautological ? $"UPDATE {targetName ?? "table"} with tautological WHERE clause"
                : $"UPDATE {targetName ?? "table"}";
            return new ClassifiedStatement(unscoped ? "dmlUnscoped" : "dmlScoped", kind, startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: isTemp, ReadOnlyAllowed: false,
                Summary: summary, TargetName: targetName,
                ReadOnlyReason: "UPDATE is not allowed in Read-Only mode.");
        }

        if (stmt is MergeStatement merge && merge.MergeSpecification is { } mergeSpec)
        {
            var (targetName, isTemp) = ResolveTarget(mergeSpec.Target, null);
            var hasUnscopedSourceDelete = mergeSpec.ActionClauses.Any(clause =>
                clause.Condition == MergeCondition.NotMatchedBySource
                && clause.Action is DeleteMergeAction
                && clause.SearchCondition is null);
            var cat = hasUnscopedSourceDelete ? "dmlUnscoped" : "dmlScoped";
            var kind = hasUnscopedSourceDelete ? "MERGE (WHEN NOT MATCHED BY SOURCE THEN DELETE)" : "MERGE";
            var summary = hasUnscopedSourceDelete
                ? $"MERGE INTO {targetName ?? "table"} with WHEN NOT MATCHED BY SOURCE THEN DELETE"
                : $"MERGE INTO {targetName ?? "table"}";
            return new ClassifiedStatement(cat, kind, startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: isTemp, ReadOnlyAllowed: false,
                Summary: summary, TargetName: targetName,
                ReadOnlyReason: "MERGE is not allowed in Read-Only mode.");
        }

        if (stmt is InsertStatement ins && ins.InsertSpecification is { } insSpec)
        {
            var (targetName, isTemp) = ResolveTarget(insSpec.Target, null);
            return new ClassifiedStatement("dmlScoped", "INSERT", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: isTemp, ReadOnlyAllowed: false,
                Summary: targetName is null ? "INSERT statement" : $"INSERT INTO {targetName}",
                TargetName: targetName,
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
            return new ClassifiedStatement("destructiveDdl", "ALTER TABLE ... DROP", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: isLocalTemp, ReadOnlyAllowed: false,
                Summary: $"ALTER TABLE {target} DROP", TargetName: target,
                ReadOnlyReason: "ALTER TABLE ... DROP is not allowed in Read-Only mode.");
        }

        if (stmt is AlterTableSwitchStatement alterSwitch)
        {
            var target = FormatSchemaObject(alterSwitch.SchemaObjectName);
            return new ClassifiedStatement("destructiveDdl", "ALTER TABLE ... SWITCH", startLine, startCol, endLine, endCol, batchNumber,
                TempOnly: false, ReadOnlyAllowed: false,
                Summary: $"ALTER TABLE {target} SWITCH", TargetName: target,
                ReadOnlyReason: "ALTER TABLE ... SWITCH is not allowed in Read-Only mode.");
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
            default:
                return false;
        }
    }

    private static bool IsContradictionSearchCondition(BooleanExpression? expr)
    {
        while (expr is BooleanParenthesisExpression paren)
            expr = paren.Expression;
        return expr is BooleanComparisonExpression cmp && TryEvalConstantComparison(cmp, out var result) && !result;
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
            default:
                return false;
        }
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
            case UnaryExpression unary when unary.UnaryExpressionType == UnaryExpressionType.Negative && TryEvalLiteral(unary.Expression, out var inner) && inner is decimal d:
                value = -d;
                return true;
            default:
                return false;
        }
    }

    private static bool HasDynamicSubtreeViolation(IReadOnlyList<ReadOnlySqlViolation> violations) =>
        violations.Any(v => IsDynamicKeyword(v.Keyword));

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
            return "DROP " + typeName[4..].ToUpperInvariant();
        return "DROP";
    }

    private static string FormatStatementType(TSqlStatement stmt)
    {
        var name = stmt.GetType().Name;
        if (name.EndsWith("Statement", StringComparison.Ordinal))
            name = name[..^"Statement".Length];
        return name.ToUpperInvariant();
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
}
