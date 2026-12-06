using System.Data;
using System.Data.Common;
using System.Globalization;
using System.Text;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Engine.Connections;

namespace Varia.Ssis.Engine.Tasks;

/// <summary>
/// Executes <c>Microsoft.ExecuteSQLTask</c> across SQL Server (OLE DB translated &amp; ADO.NET) and ODBC connections:
/// supports <c>DirectInput</c>/<c>FileConnection</c>/<c>Variable</c> SQL sources, <c>TSql160Parser</c> positional
/// <c>?</c> → <c>@__varia_pN</c> rewriting, <c>Input</c>/<c>Output</c>/<c>ReturnValue</c> parameter bindings,
/// and <c>None</c>/<c>SingleRow</c>/<c>FullResultSet</c> (<see cref="DataTable"/>)/<c>XML</c> result sets.
/// </summary>
public sealed class ExecuteSqlTaskRunner : ISsisTaskRunner
{
    private sealed record ParameterBindingDef(
        string ParameterName,
        string VariableName,
        ParameterDirection Direction,
        int DataTypeCode,
        int ParameterSize);

    private sealed record ResultBindingDef(
        string ResultName,
        string VariableName);

    public bool CanHandle(DtsxExecutable executable) =>
        TaskXmlHelper.MatchesCreationName(
            executable,
            "Microsoft.ExecuteSQLTask",
            "Microsoft.SqlServer.Dts.Tasks.ExecuteSQLTask.ExecuteSQLTask");

    public async Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var sqlDataEl = context.Executable.RawObjectData?.Descendants()
            .FirstOrDefault(e => e.Name.LocalName.Equals("SqlTaskData", StringComparison.OrdinalIgnoreCase));
        if (sqlDataEl is null)
        {
            return SsisTaskExecutionOutcome.Failure($"Execute SQL Task '{context.Executable.ObjectName}' is missing <SQLTask:SqlTaskData>.");
        }

        var connRef = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, sqlDataEl, "Connection");
        if (string.IsNullOrWhiteSpace(connRef))
        {
            return SsisTaskExecutionOutcome.Failure($"Execute SQL Task '{context.Executable.ObjectName}' has no Connection configured.");
        }

        var sqlText = ResolveSqlStatement(context, sqlDataEl);
        if (string.IsNullOrWhiteSpace(sqlText))
        {
            return SsisTaskExecutionOutcome.Failure($"Execute SQL Task '{context.Executable.ObjectName}' resolved an empty SQL statement.");
        }

        var timeout = TaskXmlHelper.ParseInt(TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, sqlDataEl, "TimeOut"), 0);
        var resultType = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, sqlDataEl, "ResultType") ?? "ResultSetType_None";
        var paramBindings = ParseParameterBindings(sqlDataEl);
        var resultBindings = ParseResultBindings(sqlDataEl);

        var resolvedConn = context.RuntimeState.Connections.Resolve(
            connRef,
            expr => context.RuntimeState.EvaluateStringExpression(expr, context.Scope));

        if (resolvedConn.TranslatedFromOleDb)
        {
            context.RuntimeState.Telemetry.EmitLog(
                "information",
                context.Executable.ObjectName,
                $"Translated OLE DB provider '{resolvedConn.OriginalProvider}' to Microsoft.Data.SqlClient for connection '{resolvedConn.Name}'.");
        }

        DbConnection dbConn;
        var isRetained = false;
        if (context.RuntimeState.Options.DbConnectionFactoryOverride is not null)
        {
            dbConn = await context.RuntimeState.Options.DbConnectionFactoryOverride(resolvedConn, cancellationToken).ConfigureAwait(false);
        }
        else
        {
            (dbConn, isRetained) = await context.RuntimeState.Connections.AcquireDbConnectionAsync(resolvedConn, cancellationToken).ConfigureAwait(false);
        }

        try
        {
            if (dbConn.State != ConnectionState.Open)
            {
                await dbConn.OpenAsync(cancellationToken).ConfigureAwait(false);
            }

            var effectiveSql = sqlText;
            var isSqlServer = resolvedConn.Kind == SsisEngineConnectionKind.SqlServer;
            TsqlParameterRewriteResult? rewritten = null;
            if (isSqlServer)
            {
                rewritten = TsqlParameterRewriter.RewritePositionalParameters(sqlText);
                effectiveSql = rewritten.RewrittenSql;
            }

            using var cmd = dbConn.CreateCommand();
            cmd.CommandText = effectiveSql;
            if (timeout > 0)
            {
                cmd.CommandTimeout = timeout;
            }

            var boundParameters = BindParameters(cmd, paramBindings, rewritten, isSqlServer, context);

            long? rowsAffected = null;
            if (IsResultType(resultType, "None", "ResultSetType_None", "0"))
            {
                rowsAffected = await cmd.ExecuteNonQueryAsync(cancellationToken).ConfigureAwait(false);
            }
            else if (IsResultType(resultType, "SingleRow", "ResultSetType_SingleRow", "1"))
            {
                await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
                if (!await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                {
                    return SsisTaskExecutionOutcome.Failure(
                        $"Execute SQL Task '{context.Executable.ObjectName}' expected a SingleRow result set but the query returned 0 rows.");
                }
                MapSingleRowResults(reader, resultBindings, context);
                rowsAffected = 1;
            }
            else if (IsResultType(resultType, "FullResultSet", "ResultSetType_Rowset", "2"))
            {
                await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
                var (tableOrSet, rowCount) = await ReadFullResultSetAsync(reader, cancellationToken).ConfigureAwait(false);
                rowsAffected = rowCount;
                var target = resultBindings.FirstOrDefault(r => r.ResultName == "0") ?? resultBindings.FirstOrDefault();
                if (target is not null)
                {
                    context.RuntimeState.SetVariableValue(context.Scope, target.VariableName, tableOrSet);
                }
            }
            else if (IsResultType(resultType, "XML", "ResultSetType_XML", "3"))
            {
                await using var reader = await cmd.ExecuteReaderAsync(cancellationToken).ConfigureAwait(false);
                var xmlBuilder = new StringBuilder();
                long count = 0;
                while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
                {
                    count++;
                    if (!reader.IsDBNull(0))
                    {
                        xmlBuilder.Append(Convert.ToString(reader.GetValue(0), CultureInfo.InvariantCulture));
                    }
                }
                rowsAffected = count;
                var target = resultBindings.FirstOrDefault(r => r.ResultName == "0") ?? resultBindings.FirstOrDefault();
                if (target is not null)
                {
                    context.RuntimeState.SetVariableValue(context.Scope, target.VariableName, xmlBuilder.ToString());
                }
            }
            else
            {
                return SsisTaskExecutionOutcome.Failure(
                    $"Execute SQL Task '{context.Executable.ObjectName}' has unsupported ResultType '{resultType}'.");
            }

            // Write Output and ReturnValue parameters back into bound SSIS variables!
            foreach (var (binding, dbParam) in boundParameters)
            {
                if (binding.Direction is ParameterDirection.Output or ParameterDirection.InputOutput or ParameterDirection.ReturnValue)
                {
                    var val = dbParam.Value == DBNull.Value ? null : dbParam.Value;
                    context.RuntimeState.SetVariableValue(context.Scope, binding.VariableName, val);
                }
            }

            return SsisTaskExecutionOutcome.Success(rowsAffected);
        }
        finally
        {
            if (!isRetained)
            {
                await dbConn.DisposeAsync().ConfigureAwait(false);
            }
        }
    }

    private static string ResolveSqlStatement(SsisTaskExecutionContext context, XElement sqlDataEl)
    {
        var sourceType = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, sqlDataEl, "SqlStatementSourceType") ?? "DirectInput";
        var source = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, sqlDataEl, "SqlStatementSource") ?? string.Empty;

        if (sourceType.Equals("Variable", StringComparison.OrdinalIgnoreCase) || sourceType == "3")
        {
            var raw = context.RuntimeState.GetVariableValue(context.Scope, source);
            return Convert.ToString(raw, CultureInfo.InvariantCulture) ?? string.Empty;
        }

        if (sourceType.Equals("FileConnection", StringComparison.OrdinalIgnoreCase) || sourceType == "2")
        {
            var fileConn = context.RuntimeState.Connections.Resolve(
                source,
                expr => context.RuntimeState.EvaluateStringExpression(expr, context.Scope));
            var path = fileConn.ConnectionString;
            if (!File.Exists(path))
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.TaskFailed,
                    $"SQL FileConnection '{fileConn.Name}' file '{path}' does not exist.");
            }
            return File.ReadAllText(path);
        }

        return source;
    }

    private static List<ParameterBindingDef> ParseParameterBindings(XElement sqlDataEl)
    {
        var list = new List<ParameterBindingDef>();
        foreach (var el in sqlDataEl.Elements().Where(e => e.Name.LocalName.Equals("ParameterBinding", StringComparison.OrdinalIgnoreCase)))
        {
            var paramName = TaskXmlHelper.GetAttr(el, "ParameterName") ?? list.Count.ToString(CultureInfo.InvariantCulture);
            var varName = TaskXmlHelper.GetAttr(el, "DtsVariableName") ?? string.Empty;
            var dirRaw = TaskXmlHelper.GetAttr(el, "ParameterDirection") ?? "Input";
            var dataType = TaskXmlHelper.ParseInt(TaskXmlHelper.GetAttr(el, "DataType"), -1);
            var size = TaskXmlHelper.ParseInt(TaskXmlHelper.GetAttr(el, "ParameterSize"), -1);

            if (string.IsNullOrWhiteSpace(varName)) continue;

            var dir = dirRaw.Trim().ToLowerInvariant() switch
            {
                "output" or "1" => ParameterDirection.Output,
                "inputoutput" => ParameterDirection.InputOutput,
                "returnvalue" or "2" => ParameterDirection.ReturnValue,
                _ => ParameterDirection.Input,
            };
            list.Add(new ParameterBindingDef(paramName.Trim(), varName.Trim(), dir, dataType, size));
        }
        return list;
    }

    private static List<ResultBindingDef> ParseResultBindings(XElement sqlDataEl)
    {
        var list = new List<ResultBindingDef>();
        foreach (var el in sqlDataEl.Elements().Where(e => e.Name.LocalName.Equals("ResultBinding", StringComparison.OrdinalIgnoreCase)))
        {
            var resultName = TaskXmlHelper.GetAttr(el, "ResultName") ?? "0";
            var varName = TaskXmlHelper.GetAttr(el, "DtsVariableName") ?? string.Empty;
            if (!string.IsNullOrWhiteSpace(varName))
            {
                list.Add(new ResultBindingDef(resultName.Trim(), varName.Trim()));
            }
        }
        return list;
    }

    private static List<(ParameterBindingDef Binding, DbParameter Parameter)> BindParameters(
        DbCommand cmd,
        List<ParameterBindingDef> bindings,
        TsqlParameterRewriteResult? rewritten,
        bool isSqlServer,
        SsisTaskExecutionContext context)
    {
        var bound = new List<(ParameterBindingDef, DbParameter)>(bindings.Count);
        foreach (var b in bindings)
        {
            var p = cmd.CreateParameter();
            p.Direction = b.Direction;

            if (isSqlServer && int.TryParse(b.ParameterName, NumberStyles.Integer, CultureInfo.InvariantCulture, out var ordinal))
            {
                p.ParameterName = rewritten is not null && ordinal >= 0 && ordinal < rewritten.ParameterNames.Count
                    ? rewritten.ParameterNames[ordinal]
                    : TsqlParameterRewriter.DefaultParameterPrefix + ordinal;
            }
            else if (isSqlServer && !b.ParameterName.StartsWith('@'))
            {
                p.ParameterName = "@" + b.ParameterName;
            }
            else
            {
                p.ParameterName = b.ParameterName;
            }

            if (b.ParameterSize > 0)
            {
                p.Size = b.ParameterSize;
            }
            else if (b.Direction is ParameterDirection.Output or ParameterDirection.InputOutput)
            {
                p.Size = 4000;
            }

            if (b.Direction is ParameterDirection.Input or ParameterDirection.InputOutput)
            {
                var val = context.RuntimeState.GetVariableValue(context.Scope, b.VariableName);
                p.Value = val ?? DBNull.Value;
            }
            else
            {
                p.Value = DBNull.Value;
            }

            cmd.Parameters.Add(p);
            bound.Add((b, p));
        }
        return bound;
    }

    private static void MapSingleRowResults(
        DbDataReader reader,
        List<ResultBindingDef> bindings,
        SsisTaskExecutionContext context)
    {
        foreach (var b in bindings)
        {
            int ordinal;
            if (int.TryParse(b.ResultName, NumberStyles.Integer, CultureInfo.InvariantCulture, out var idx))
            {
                ordinal = idx;
            }
            else
            {
                ordinal = reader.GetOrdinal(b.ResultName);
            }
            var val = reader.IsDBNull(ordinal) ? null : reader.GetValue(ordinal);
            context.RuntimeState.SetVariableValue(context.Scope, b.VariableName, val);
        }
    }

    private static async Task<(object ResultObject, long TotalRows)> ReadFullResultSetAsync(
        DbDataReader reader,
        CancellationToken cancellationToken)
    {
        var tables = new List<DataTable>();
        long totalRows = 0;

        do
        {
            var table = new DataTable($"Result{tables.Count}");
            for (var i = 0; i < reader.FieldCount; i++)
            {
                var colName = reader.GetName(i);
                if (string.IsNullOrWhiteSpace(colName) || table.Columns.Contains(colName))
                {
                    colName = $"Column{i}";
                }
                table.Columns.Add(colName, reader.GetFieldType(i) ?? typeof(object));
            }

            var values = new object[reader.FieldCount];
            while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
            {
                reader.GetValues(values);
                table.Rows.Add(values);
                totalRows++;
            }
            tables.Add(table);
        }
        while (await reader.NextResultAsync(cancellationToken).ConfigureAwait(false));

        if (tables.Count == 1)
        {
            return (tables[0], totalRows);
        }

        var ds = new DataSet();
        foreach (var t in tables) ds.Tables.Add(t);
        return (ds, totalRows);
    }

    private static bool IsResultType(string actual, params string[] candidates) =>
        candidates.Any(c => actual.Trim().Equals(c, StringComparison.OrdinalIgnoreCase));
}
