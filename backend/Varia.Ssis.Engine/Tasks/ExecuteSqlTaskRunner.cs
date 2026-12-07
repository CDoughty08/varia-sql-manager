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
        var isStoredProc = TaskXmlHelper.ParseBool(
            TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, sqlDataEl, "IsStoredProcedure"),
            defaultValue: false);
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
        if (resolvedConn.TranslationWarnings is { Count: > 0 })
        {
            foreach (var warning in resolvedConn.TranslationWarnings)
            {
                context.RuntimeState.Telemetry.EmitLog("warning", context.Executable.ObjectName, warning);
            }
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
            if (isSqlServer && !isStoredProc)
            {
                rewritten = TsqlParameterRewriter.RewritePositionalParameters(sqlText);
                effectiveSql = rewritten.RewrittenSql;
            }

            using var cmd = dbConn.CreateCommand();
            cmd.CommandText = effectiveSql;
            if (isStoredProc)
            {
                cmd.CommandType = CommandType.StoredProcedure;
            }
            // In SSIS Execute SQL Task, TimeOut=0 explicitly means infinite timeout (no 30s default).
            if (timeout >= 0)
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
            var path = context.RuntimeState.ResolveSafeEnginePath(
                fileConn.ConnectionString,
                $"SQL FileConnection '{fileConn.Name}'");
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

            // SSIS ExecuteSQLTask ParameterDirections numeric enum: 1 = Input, 2 = Output, 3 = ReturnValue.
            var dir = dirRaw.Trim().ToLowerInvariant() switch
            {
                "output" or "2" => ParameterDirection.Output,
                "inputoutput" => ParameterDirection.InputOutput,
                "returnvalue" or "3" => ParameterDirection.ReturnValue,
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
        // M-41: ODBC/positional '?' drivers bind strictly by DbParameterCollection order, so sort numeric
        // ParameterName ordinals (e.g. "0", "1", "2") when XML declares bindings out of order.
        IEnumerable<ParameterBindingDef> orderedBindings = bindings;
        if (!isSqlServer && bindings.Count > 1)
        {
            orderedBindings = bindings
                .Select((b, idx) => (
                    Binding: b,
                    HasOrdinal: int.TryParse(b.ParameterName, NumberStyles.Integer, CultureInfo.InvariantCulture, out var ord),
                    Ordinal: int.TryParse(b.ParameterName, NumberStyles.Integer, CultureInfo.InvariantCulture, out var o2) ? o2 : int.MaxValue,
                    Index: idx))
                .OrderBy(x => x.HasOrdinal ? 0 : 1)
                .ThenBy(x => x.Ordinal)
                .ThenBy(x => x.Index)
                .Select(x => x.Binding);
        }

        var bound = new List<(ParameterBindingDef, DbParameter)>(bindings.Count);
        foreach (var b in orderedBindings)
        {
            var p = cmd.CreateParameter();
            // On CommandType.Text, Microsoft.Data.SqlClient omits ParameterDirection.ReturnValue from sp_executesql
            // @params declarations (throwing SqlException 137 for `EXEC @__varia_p0 = dbo.Proc ...`). Bind inline
            // text return values as Output on the SqlCommand while keeping b.Direction for SSIS write-back.
            p.Direction = isSqlServer && cmd.CommandType == CommandType.Text && b.Direction == ParameterDirection.ReturnValue
                ? ParameterDirection.Output
                : b.Direction;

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

            var resolvedDbType = ResolveParameterDbType(b, context);
            if (resolvedDbType.HasValue)
            {
                p.DbType = resolvedDbType.Value;
            }

            if (b.ParameterSize > 0)
            {
                p.Size = b.ParameterSize;
            }
            else if (p.Direction is ParameterDirection.Output or ParameterDirection.InputOutput
                && IsVariableLengthDbType(p.DbType))
            {
                p.Size = 4000;
            }

            // M-41: Output/InputOutput Decimal/Currency parameters default to Scale=0 in SqlClient unless set explicitly.
            if (p.Direction is ParameterDirection.Output or ParameterDirection.InputOutput
                && p.DbType is DbType.Decimal or DbType.Currency)
            {
                byte prec = p.DbType == DbType.Currency ? (byte)19 : (byte)38;
                byte scale = p.DbType == DbType.Currency ? (byte)4 : (byte)10;
                if (p.DbType == DbType.Decimal
                    && context.Scope.TryResolve(b.VariableName, out var boundVar)
                    && boundVar is not null
                    && boundVar.DataType.IsDecimalLike
                    && boundVar.DataType.Scale is > 10 and <= 38)
                {
                    scale = (byte)Math.Min(boundVar.DataType.Scale.Value, prec);
                }
                p.Precision = prec;
                p.Scale = scale;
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

    private static DbType? ResolveParameterDbType(ParameterBindingDef binding, SsisTaskExecutionContext context)
    {
        // Map explicit OLE DB / SSIS DataType codes when supplied.
        var fromCode = binding.DataTypeCode switch
        {
            2 => DbType.Int16,
            3 => DbType.Int32,
            4 => DbType.Single,
            5 => DbType.Double,
            6 => DbType.Currency,
            7 or 135 => DbType.DateTime2,
            8 or 130 => DbType.String,
            11 => DbType.Boolean,
            14 or 131 => DbType.Decimal,
            16 => DbType.SByte,
            17 => DbType.Byte,
            18 => DbType.UInt16,
            19 => DbType.UInt32,
            20 => DbType.Int64,
            21 => DbType.UInt64,
            72 => DbType.Guid,
            128 or 204 => DbType.Binary,
            129 or 200 => DbType.AnsiString,
            133 => DbType.Date,
            134 or 145 => DbType.Time,
            _ => (DbType?)null,
        };
        if (fromCode.HasValue)
        {
            return fromCode.Value;
        }

        if (context.Scope.TryResolve(binding.VariableName, out var variable) && variable is not null)
        {
            var fromVar = variable.DataType.Kind switch
            {
                Core.Expressions.SsisDataTypeKind.Bool => DbType.Boolean,
                Core.Expressions.SsisDataTypeKind.I1 => DbType.SByte,
                Core.Expressions.SsisDataTypeKind.I2 => DbType.Int16,
                Core.Expressions.SsisDataTypeKind.I4 => DbType.Int32,
                Core.Expressions.SsisDataTypeKind.I8 => DbType.Int64,
                Core.Expressions.SsisDataTypeKind.UI1 => DbType.Byte,
                Core.Expressions.SsisDataTypeKind.UI2 => DbType.UInt16,
                Core.Expressions.SsisDataTypeKind.UI4 => DbType.UInt32,
                Core.Expressions.SsisDataTypeKind.UI8 => DbType.UInt64,
                Core.Expressions.SsisDataTypeKind.R4 => DbType.Single,
                Core.Expressions.SsisDataTypeKind.R8 => DbType.Double,
                Core.Expressions.SsisDataTypeKind.Cy => DbType.Currency,
                Core.Expressions.SsisDataTypeKind.Decimal or Core.Expressions.SsisDataTypeKind.Numeric => DbType.Decimal,
                Core.Expressions.SsisDataTypeKind.Str or Core.Expressions.SsisDataTypeKind.Text => DbType.AnsiString,
                Core.Expressions.SsisDataTypeKind.Wstr or Core.Expressions.SsisDataTypeKind.NText => DbType.String,
                Core.Expressions.SsisDataTypeKind.DbDate => DbType.Date,
                Core.Expressions.SsisDataTypeKind.DbTime or Core.Expressions.SsisDataTypeKind.DbTime2 => DbType.Time,
                Core.Expressions.SsisDataTypeKind.Date or Core.Expressions.SsisDataTypeKind.DbTimestamp
                    or Core.Expressions.SsisDataTypeKind.DbTimestamp2 or Core.Expressions.SsisDataTypeKind.FileTime => DbType.DateTime2,
                Core.Expressions.SsisDataTypeKind.DbTimestampOffset => DbType.DateTimeOffset,
                Core.Expressions.SsisDataTypeKind.Guid => DbType.Guid,
                Core.Expressions.SsisDataTypeKind.Bytes or Core.Expressions.SsisDataTypeKind.Image => DbType.Binary,
                _ => (DbType?)null,
            };
            if (fromVar.HasValue)
            {
                return fromVar.Value;
            }
        }

        return binding.Direction == ParameterDirection.ReturnValue ? DbType.Int32 : null;
    }

    private static bool IsVariableLengthDbType(DbType dbType) => dbType is
        DbType.String
        or DbType.AnsiString
        or DbType.StringFixedLength
        or DbType.AnsiStringFixedLength
        or DbType.Binary
        or DbType.Xml;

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
