using System.Data;
using System.Data.Common;
using Microsoft.Data.SqlClient;
using Varia.Ssis.Core;
using Varia.Ssis.Engine.Tasks;

namespace Varia.Ssis.Engine.DataFlow.Sources;

/// <summary>
/// Shared relational <see cref="DbDataReader"/> streaming engine used by OLE DB, ADO.NET, and ODBC Sources.
/// Streams rows into typed columnar <see cref="PipelineBatch"/>es with full column-level error/truncation
/// disposition handling (<c>RD_FailComponent</c>, <c>RD_IgnoreFailure</c>, <c>RD_RedirectRow</c>) and
/// full 29-38 digit <see cref="System.Data.SqlTypes.SqlDecimal"/> extraction on <see cref="SqlDataReader"/>.
/// </summary>
internal static class DbSourceStreamer
{
    public static async Task<long> StreamReaderAsync(
        DbDataReader reader,
        PipelineOperatorContext context,
        CancellationToken cancellationToken)
    {
        var primaryOut = context.GetPrimaryOutput();
        if (primaryOut is null)
        {
            return 0;
        }

        var errorOut = context.GetErrorOutput();
        var outSchema = primaryOut.Schema;
        if (outSchema.Count == 0 && reader.FieldCount > 0)
        {
            outSchema = BuildSchemaFromReader(reader);
        }

        var errSchema = errorOut?.Schema ?? outSchema.WithErrorOutputColumns();
        var batchCapacity = context.ComputeBatchCapacity(outSchema);

        // Map each output column to its reader ordinal (preferring ExternalMetadataColumn name, then column name, then ordinal).
        var readerOrdinals = ResolveReaderOrdinals(reader, context.Component, outSchema);
        var sqlReader = reader as SqlDataReader;
        var colCount = outSchema.Count;
        var readerFieldTypes = new Type?[colCount];
        var strEncodings = new System.Text.Encoding?[colCount];
        var targetPrecisions = new byte[colCount];
        var targetScales = new byte[colCount];
        var isSqlDecimalCol = new bool[colCount];

        for (var c = 0; c < colCount; c++)
        {
            var col = outSchema[c];
            var rOrd = readerOrdinals[c];
            if (rOrd >= 0 && rOrd < reader.FieldCount)
            {
                readerFieldTypes[c] = reader.GetFieldType(rOrd);
                if (sqlReader is not null)
                {
                    isSqlDecimalCol[c] = sqlReader.GetProviderSpecificFieldType(rOrd) == typeof(System.Data.SqlTypes.SqlDecimal);
                }
            }
            if (col.DataType.Kind == Varia.Ssis.Core.Expressions.SsisDataTypeKind.Str)
            {
                strEncodings[c] = PipelineTypeConverter.ResolveEncodingFailClosed(col.DataType.CodePage ?? 1252);
            }
            if (col.DataType.IsDecimalLike)
            {
                var p = (byte)Math.Clamp(col.DataType.Kind == Varia.Ssis.Core.Expressions.SsisDataTypeKind.Cy ? 19 : col.DataType.Kind == Varia.Ssis.Core.Expressions.SsisDataTypeKind.Decimal ? 29 : (col.DataType.Precision ?? 18), 1, 38);
                var s = (byte)Math.Clamp(col.DataType.Kind == Varia.Ssis.Core.Expressions.SsisDataTypeKind.Cy ? 4 : (col.DataType.Scale ?? 0), 0, p);
                targetPrecisions[c] = p;
                targetScales[c] = s;
            }
        }
        var hasRedirectable = errorOut is not null && outSchema.Columns.Any(col =>
            col.ErrorRowDisposition == PipelineErrorDisposition.RedirectRow
            || col.TruncationRowDisposition == PipelineErrorDisposition.RedirectRow);

        var batch = new PipelineBatch(outSchema, batchCapacity);
        long totalRows = 0;

        if (!hasRedirectable)
        {
            // Precompute per-column fast-read dispatch table ONCE before streaming rows.
            var colModes = new byte[colCount];
            var colMaxLens = new int[colCount];
            var colDefs = new PipelineColumnDef[colCount];
            for (var c = 0; c < colCount; c++)
            {
                var col = outSchema[c];
                colDefs[c] = col;
                var ft = readerFieldTypes[c];
                var kind = col.DataType.Kind;
                colMaxLens[c] = kind == Varia.Ssis.Core.Expressions.SsisDataTypeKind.Wstr
                    ? (col.DataType.Length ?? 4000)
                    : (col.DataType.Length ?? 8000);
                colModes[c] = (kind, ft) switch
                {
                    (Varia.Ssis.Core.Expressions.SsisDataTypeKind.I4, Type t) when t == typeof(int) => 1,
                    (Varia.Ssis.Core.Expressions.SsisDataTypeKind.I8, Type t) when t == typeof(long) => 2,
                    (Varia.Ssis.Core.Expressions.SsisDataTypeKind.R8, Type t) when t == typeof(double) => 3,
                    (Varia.Ssis.Core.Expressions.SsisDataTypeKind.R4, Type t) when t == typeof(float) => 4,
                    (Varia.Ssis.Core.Expressions.SsisDataTypeKind.Bool, Type t) when t == typeof(bool) => 5,
                    (Varia.Ssis.Core.Expressions.SsisDataTypeKind.I2, Type t) when t == typeof(short) => 6,
                    (Varia.Ssis.Core.Expressions.SsisDataTypeKind.UI1, Type t) when t == typeof(byte) => 7,
                    (Varia.Ssis.Core.Expressions.SsisDataTypeKind.Guid, Type t) when t == typeof(Guid) => 8,
                    (Varia.Ssis.Core.Expressions.SsisDataTypeKind.Date or Varia.Ssis.Core.Expressions.SsisDataTypeKind.DbTimestamp
                        or Varia.Ssis.Core.Expressions.SsisDataTypeKind.DbTimestamp2 or Varia.Ssis.Core.Expressions.SsisDataTypeKind.FileTime, Type t) when t == typeof(DateTime) => 9,
                    (Varia.Ssis.Core.Expressions.SsisDataTypeKind.DbDate, Type t) when t == typeof(DateTime) => 10,
                    (Varia.Ssis.Core.Expressions.SsisDataTypeKind.Cy or Varia.Ssis.Core.Expressions.SsisDataTypeKind.Decimal
                        or Varia.Ssis.Core.Expressions.SsisDataTypeKind.Numeric, Type t) when t == typeof(decimal) => 11,
                    (Varia.Ssis.Core.Expressions.SsisDataTypeKind.Wstr, Type t) when t == typeof(string) => 12,
                    (Varia.Ssis.Core.Expressions.SsisDataTypeKind.Str, Type t) when t == typeof(string) => 13,
                    _ => 0,
                };
            }

            var compName = context.Component.Name;
            while (FillBatchSync(
                reader, sqlReader, batch, colDefs, readerOrdinals, isSqlDecimalCol,
                colModes, colMaxLens, strEncodings, targetPrecisions, targetScales,
                compName, cancellationToken))
            {
                totalRows += batch.RowCount;
                batch.RecomputeEstimatedBytes();
                await primaryOut.WriteBatchAsync(batch, cancellationToken).ConfigureAwait(false);
                batch = new PipelineBatch(outSchema, batchCapacity);
            }

            if (batch.RowCount > 0)
            {
                totalRows += batch.RowCount;
                batch.RecomputeEstimatedBytes();
                batch.EndOfRowset = true;
                await primaryOut.WriteBatchAsync(batch, cancellationToken).ConfigureAwait(false);
            }
            else
            {
                await primaryOut.WriteBatchAsync(new PipelineBatch(outSchema, 1) { EndOfRowset = true }, cancellationToken).ConfigureAwait(false);
            }
            return totalRows;
        }

        PipelineBatch? errorBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(batchCapacity, 2_048)) : null;
        var rawValues = new object?[colCount];
        var rowValues = new object?[colCount];

        while (await reader.ReadAsync(cancellationToken).ConfigureAwait(false))
        {
            cancellationToken.ThrowIfCancellationRequested();

            // Read every mapped column ONCE per row (preserving full 38-digit SqlDecimal on SqlDataReader)
            // and cache rawValues for both normal conversion and error-output redirect without re-reading reader.
            for (var c = 0; c < colCount; c++)
            {
                var rOrd = readerOrdinals[c];
                if (rOrd < 0 || reader.IsDBNull(rOrd))
                {
                    rawValues[c] = null;
                }
                else if (sqlReader is not null && isSqlDecimalCol[c])
                {
                    rawValues[c] = sqlReader.GetSqlDecimal(rOrd);
                }
                else
                {
                    rawValues[c] = reader.GetValue(rOrd);
                }
            }

            var redirected = false;
            var errCode = 0;
            var errColLineage = 0;

            for (var c = 0; c < outSchema.Count; c++)
            {
                var col = outSchema[c];
                var raw = rawValues[c];

                var conv = PipelineTypeConverter.ConvertValue(raw, col.DataType);
                if (!conv.Succeeded)
                {
                    var decision = ErrorDispositionEngine.Evaluate(
                        col.ErrorRowDisposition,
                        isTruncation: false,
                        conv.ErrorCode,
                        col.NumericLineageId,
                        context.Component.Name,
                        conv.ErrorMessage ?? $"Column '{col.Name}' conversion failed.",
                        hasErrorOutput: errorOut is not null);
                    if (decision.Action == ErrorRowAction.RedirectToError)
                    {
                        redirected = true;
                        errCode = decision.ErrorCode;
                        errColLineage = decision.ErrorColumn;
                        break;
                    }
                    rowValues[c] = null;
                }
                else if (conv.Truncated)
                {
                    var decision = ErrorDispositionEngine.Evaluate(
                        col.TruncationRowDisposition,
                        isTruncation: true,
                        ErrorDispositionEngine.TruncationErrorCode,
                        col.NumericLineageId,
                        context.Component.Name,
                        $"Column '{col.Name}' value truncated to {col.DataType.ToSsisString()}.",
                        hasErrorOutput: errorOut is not null);
                    if (decision.Action == ErrorRowAction.RedirectToError)
                    {
                        redirected = true;
                        errCode = decision.ErrorCode;
                        errColLineage = decision.ErrorColumn;
                        break;
                    }
                    rowValues[c] = conv.Value;
                }
                else
                {
                    rowValues[c] = conv.Value;
                }
            }

            if (redirected && errorBatch is not null)
            {
                var errRow = errorBatch.AllocateRow();
                for (var c = 0; c < outSchema.Count && c < errorBatch.Columns.Length; c++)
                {
                    var raw = rawValues[c];
                    if (raw is null) errorBatch.Columns[c].SetNull(errRow);
                    else
                    {
                        var safeConv = PipelineTypeConverter.ConvertValue(raw, errorBatch.Schema[c].DataType);
                        errorBatch.Columns[c].SetValueDirect(errRow, safeConv.Succeeded ? safeConv.Value : null);
                    }
                }
                if (errorBatch.Schema.TryGetOrdinalByName("ErrorCode", out var ecIdx))
                    errorBatch.Columns[ecIdx].SetInt32(errRow, errCode);
                if (errorBatch.Schema.TryGetOrdinalByName("ErrorColumn", out var colIdx))
                    errorBatch.Columns[colIdx].SetInt32(errRow, errColLineage);
                errorBatch.CommitRowEstimatedBytes(errRow);

                if (errorBatch.IsFull)
                {
                    await errorOut!.WriteBatchAsync(errorBatch, cancellationToken).ConfigureAwait(false);
                    errorBatch = new PipelineBatch(errSchema, Math.Min(batchCapacity, 2_048));
                }
                continue;
            }

            var dstRow = batch.AllocateRow();
            for (var c = 0; c < outSchema.Count; c++)
            {
                batch.Columns[c].SetValueDirect(dstRow, rowValues[c]);
            }
            batch.CommitRowEstimatedBytes(dstRow);
            totalRows++;

            if (batch.IsFull)
            {
                await primaryOut.WriteBatchAsync(batch, cancellationToken).ConfigureAwait(false);
                batch = new PipelineBatch(outSchema, batchCapacity);
            }
        }

        if (batch.RowCount > 0)
        {
            batch.EndOfRowset = true;
            await primaryOut.WriteBatchAsync(batch, cancellationToken).ConfigureAwait(false);
        }
        else
        {
            var eof = new PipelineBatch(outSchema, 1) { EndOfRowset = true };
            await primaryOut.WriteBatchAsync(eof, cancellationToken).ConfigureAwait(false);
        }

        if (errorOut is not null && errorBatch is not null)
        {
            errorBatch.EndOfRowset = true;
            if (errorBatch.RowCount > 0)
            {
                await errorOut.WriteBatchAsync(errorBatch, cancellationToken).ConfigureAwait(false);
            }
        }

        return totalRows;
    }

    private static bool FillBatchSync(
        DbDataReader reader,
        SqlDataReader? sqlReader,
        PipelineBatch batch,
        PipelineColumnDef[] colDefs,
        int[] readerOrdinals,
        bool[] isSqlDecimalCol,
        byte[] colModes,
        int[] colMaxLens,
        System.Text.Encoding?[] strEncodings,
        byte[] targetPrecisions,
        byte[] targetScales,
        string componentName,
        CancellationToken cancellationToken)
    {
        var cols = batch.Columns;
        var colCount = cols.Length;
        var capacity = batch.Capacity;
        var row = 0;

        cancellationToken.ThrowIfCancellationRequested();
        while (row < capacity && reader.Read())
        {
            if ((row & 63) == 0) cancellationToken.ThrowIfCancellationRequested();
            var dstRow = batch.AllocateRow();

            for (var c = 0; c < colCount; c++)
            {
                var rOrd = readerOrdinals[c];
                if (rOrd < 0 || reader.IsDBNull(rOrd))
                {
                    cols[c].SetNull(dstRow);
                    continue;
                }

                object? fallbackRaw = null;
                switch (colModes[c])
                {
                    case 1:
                        cols[c].SetInt32(dstRow, reader.GetInt32(rOrd));
                        continue;
                    case 2:
                        cols[c].SetInt64(dstRow, reader.GetInt64(rOrd));
                        continue;
                    case 3:
                    {
                        var d = reader.GetDouble(rOrd);
                        if (double.IsFinite(d)) { cols[c].SetDouble(dstRow, d); continue; }
                        fallbackRaw = d;
                        break;
                    }
                    case 4:
                    {
                        var f = reader.GetFloat(rOrd);
                        if (float.IsFinite(f)) { cols[c].SetSingle(dstRow, f); continue; }
                        fallbackRaw = f;
                        break;
                    }
                    case 5:
                        cols[c].SetBool(dstRow, reader.GetBoolean(rOrd));
                        continue;
                    case 6:
                        cols[c].SetInt16(dstRow, reader.GetInt16(rOrd));
                        continue;
                    case 7:
                        cols[c].SetByte(dstRow, reader.GetByte(rOrd));
                        continue;
                    case 8:
                        cols[c].SetGuid(dstRow, reader.GetGuid(rOrd));
                        continue;
                    case 9:
                        cols[c].SetDateTime(dstRow, reader.GetDateTime(rOrd));
                        continue;
                    case 10:
                        cols[c].SetDateTime(dstRow, reader.GetDateTime(rOrd).Date);
                        continue;
                    case 11:
                    {
                        try
                        {
                            var sd = sqlReader is not null && isSqlDecimalCol[c]
                                ? sqlReader.GetSqlDecimal(rOrd)
                                : new System.Data.SqlTypes.SqlDecimal(reader.GetDecimal(rOrd));
                            fallbackRaw = sd;
                            var tp = targetPrecisions[c];
                            var ts = targetScales[c];
                            if (sd.Precision != tp || sd.Scale != ts) sd = System.Data.SqlTypes.SqlDecimal.ConvertToPrecScale(sd, tp, ts);
                            cols[c].SetSqlDecimal(dstRow, sd);
                            continue;
                        }
                        catch (Exception ex) when (ex is System.Data.SqlTypes.SqlTypeException or OverflowException)
                        {
                            break;
                        }
                    }
                    case 12:
                    {
                        var s = reader.GetString(rOrd);
                        var maxChars = colMaxLens[c];
                        if (maxChars > 0 && s.Length > maxChars)
                        {
                            var col = colDefs[c];
                            ErrorDispositionEngine.Evaluate(col.TruncationRowDisposition, true, ErrorDispositionEngine.TruncationErrorCode, col.NumericLineageId, componentName, $"Column '{col.Name}' value truncated to {col.DataType.ToSsisString()}.", false);
                            s = s[..maxChars];
                        }
                        cols[c].SetString(dstRow, s);
                        continue;
                    }
                    case 13:
                    {
                        var s = reader.GetString(rOrd);
                        var (res, _, _, trunc) = Varia.Ssis.Core.Expressions.SsisCodePages.TruncateToCodePageBytes(s, strEncodings[c]!, colMaxLens[c]);
                        if (trunc)
                        {
                            var col = colDefs[c];
                            ErrorDispositionEngine.Evaluate(col.TruncationRowDisposition, true, ErrorDispositionEngine.TruncationErrorCode, col.NumericLineageId, componentName, $"Column '{col.Name}' value truncated to {col.DataType.ToSsisString()}.", false);
                        }
                        cols[c].SetString(dstRow, res);
                        continue;
                    }
                }

                // General fallback for cross-type conversions or non-finite floats (reusing value if already read)
                var colDef = colDefs[c];
                var raw = fallbackRaw ?? (sqlReader is not null && isSqlDecimalCol[c]
                    ? (object)sqlReader.GetSqlDecimal(rOrd)
                    : reader.GetValue(rOrd));
                var conv = PipelineTypeConverter.ConvertValue(raw, colDef.DataType);
                if (!conv.Succeeded)
                {
                    ErrorDispositionEngine.Evaluate(colDef.ErrorRowDisposition, false, conv.ErrorCode, colDef.NumericLineageId, componentName, conv.ErrorMessage ?? $"Column '{colDef.Name}' conversion failed.", false);
                    cols[c].SetNull(dstRow);
                }
                else
                {
                    if (conv.Truncated)
                    {
                        ErrorDispositionEngine.Evaluate(colDef.TruncationRowDisposition, true, ErrorDispositionEngine.TruncationErrorCode, colDef.NumericLineageId, componentName, $"Column '{colDef.Name}' value truncated to {colDef.DataType.ToSsisString()}.", false);
                    }
                    cols[c].SetValueDirect(dstRow, conv.Value);
                }
            }

            row++;
        }

        return row == capacity;
    }

    private static PipelineSchema BuildSchemaFromReader(DbDataReader reader)
    {
        var cols = new List<PipelineColumnDef>(reader.FieldCount);
        for (var i = 0; i < reader.FieldCount; i++)
        {
            var name = reader.GetName(i);
            if (string.IsNullOrWhiteSpace(name)) name = $"Column{i}";
            var dt = PipelineTypeConverter.FromClrType(reader.GetFieldType(i));
            cols.Add(new PipelineColumnDef(i, name, (i + 1).ToString(), i + 1, dt));
        }
        return new PipelineSchema(cols);
    }

    private static int[] ResolveReaderOrdinals(DbDataReader reader, DtsxPipelineComponent comp, PipelineSchema outSchema)
    {
        var readerByName = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < reader.FieldCount; i++)
        {
            var n = reader.GetName(i);
            if (!string.IsNullOrWhiteSpace(n))
            {
                readerByName.TryAdd(n, i);
            }
        }

        var extById = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var primaryOutDef = comp.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        if (primaryOutDef is not null)
        {
            foreach (var ext in primaryOutDef.ExternalMetadataColumns)
            {
                if (!string.IsNullOrWhiteSpace(ext.Id)) extById.TryAdd(ext.Id, ext.Name);
                if (!string.IsNullOrWhiteSpace(ext.RefId)) extById.TryAdd(ext.RefId, ext.Name);
            }
        }

        var ordinals = new int[outSchema.Count];
        for (var i = 0; i < outSchema.Count; i++)
        {
            var col = outSchema[i];
            if (!string.IsNullOrWhiteSpace(col.ExternalMetadataColumnId)
                && extById.TryGetValue(col.ExternalMetadataColumnId!, out var extName)
                && readerByName.TryGetValue(extName, out var extOrd))
            {
                ordinals[i] = extOrd;
            }
            else if (readerByName.TryGetValue(col.Name, out var nameOrd))
            {
                ordinals[i] = nameOrd;
            }
            else if (i < reader.FieldCount)
            {
                ordinals[i] = i;
            }
            else
            {
                ordinals[i] = -1;
            }
        }
        return ordinals;
    }

    public static string QuoteTableIdentifier(string tableName, bool useDoubleQuotes = false) =>
        SqlIdentifierQuoter.QuoteMultipartTable(tableName, useDoubleQuotes);
}

/// <summary>
/// Cross-platform OLE DB Source operator: auto-translates SQL Server OLE DB connections to
/// <see cref="Microsoft.Data.SqlClient.SqlConnection"/>, supports table/variable/SQL command access modes,
/// rewrites positional <c>?</c> parameters via <see cref="TsqlParameterRewriter"/>, and streams columnar batches.
/// </summary>
public sealed class OleDbSourceOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var accessMode = context.GetIntProperty("AccessMode", 0);
        var sql = ResolveCommandText(context, accessMode);
        var commandTimeout = context.GetIntProperty("CommandTimeout", 0);

        var (conn, isRetained, _) = await context.OpenDbConnectionAsync("OleDbConnection", cancellationToken).ConfigureAwait(false);
        try
        {
            await using var cmd = conn.CreateCommand();
            // P1-54: Honor CommandTimeout == 0 (infinite timeout in SSIS / ADO.NET).
            if (commandTimeout >= 0) cmd.CommandTimeout = commandTimeout;

            var rewritten = TsqlParameterRewriter.RewritePositionalParameters(sql);
            cmd.CommandText = rewritten.RewrittenSql;
            BindParameterMappings(cmd, context, rewritten.ParameterNames);

            using var cancelReg = cancellationToken.Register(() => { try { cmd.Cancel(); } catch { } });
            try
            {
                await using var reader = await cmd.ExecuteReaderAsync(CommandBehavior.Default, cancellationToken).ConfigureAwait(false);
                return await DbSourceStreamer.StreamReaderAsync(reader, context, cancellationToken).ConfigureAwait(false);
            }
            catch when (cancellationToken.IsCancellationRequested)
            {
                throw new OperationCanceledException(cancellationToken);
            }
        }
        finally
        {
            if (!isRetained)
            {
                await conn.DisposeAsync().ConfigureAwait(false);
            }
        }
    }

    private static string ResolveCommandText(PipelineOperatorContext context, int accessMode)
    {
        switch (accessMode)
        {
            case 0: // OpenRowset (Table or View)
            {
                var table = context.GetProperty("OpenRowset");
                if (string.IsNullOrWhiteSpace(table))
                {
                    var fallbackSql = context.GetProperty("SqlCommand");
                    if (!string.IsNullOrWhiteSpace(fallbackSql)) return fallbackSql;
                    throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"OLE DB Source '{context.Component.Name}' is missing OpenRowset or SqlCommand.");
                }
                return $"SELECT * FROM {DbSourceStreamer.QuoteTableIdentifier(table)}";
            }
            case 1: // OpenRowset from Variable
            {
                var varName = context.GetProperty("OpenRowsetVariable")
                    ?? throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"OLE DB Source '{context.Component.Name}' is missing OpenRowsetVariable.");
                var table = context.TaskContext.RuntimeState.GetVariableValue(context.TaskContext.Scope, varName)?.ToString();
                if (string.IsNullOrWhiteSpace(table))
                    throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"OLE DB Source '{context.Component.Name}' variable '{varName}' is empty.");
                return $"SELECT * FROM {DbSourceStreamer.QuoteTableIdentifier(table)}";
            }
            case 2: // SQL Command
            {
                var cmd = context.GetProperty("SqlCommand");
                if (string.IsNullOrWhiteSpace(cmd))
                    throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"OLE DB Source '{context.Component.Name}' is missing SqlCommand.");
                return cmd;
            }
            case 3: // SQL Command from Variable
            {
                var varName = context.GetProperty("SqlCommandVariable")
                    ?? throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"OLE DB Source '{context.Component.Name}' is missing SqlCommandVariable.");
                var cmd = context.TaskContext.RuntimeState.GetVariableValue(context.TaskContext.Scope, varName)?.ToString();
                if (string.IsNullOrWhiteSpace(cmd))
                    throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"OLE DB Source '{context.Component.Name}' variable '{varName}' is empty.");
                return cmd;
            }
            default:
                throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed, $"OLE DB Source '{context.Component.Name}' has unsupported AccessMode {accessMode}.");
        }
    }

    private static void BindParameterMappings(DbCommand cmd, PipelineOperatorContext context, IReadOnlyList<string> paramNames)
    {
        var mappingRaw = context.GetProperty("ParameterMapping");
        if (string.IsNullOrWhiteSpace(mappingRaw) || paramNames.Count == 0) return;

        // SSIS ParameterMapping format: `"Parameter0:Input",{GUID};"Parameter1:Input",User::MinId;`
        // P1-54: Parse explicit parameter ordinals (e.g. "Parameter1:Input" -> index 1) and resolve
        // both variable names and DTSID GUIDs via SsisVariableScope's normalized DtsId index.
        var entries = mappingRaw.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var bound = new Dictionary<int, object?>();
        for (var i = 0; i < entries.Length; i++)
        {
            var comma = entries[i].IndexOf(',');
            if (comma < 0 || comma + 1 >= entries[i].Length) continue;
            var left = entries[i][..comma].Trim().Trim('"');
            var varRef = entries[i][(comma + 1)..].Trim().Trim('"');
            if (string.IsNullOrWhiteSpace(varRef)) continue;

            var ordinal = TryParseParameterOrdinal(left, fallbackOrdinal: i);
            if (ordinal < 0 || ordinal >= paramNames.Count) continue;

            object? val = null;
            if (context.TaskContext.RuntimeState.TryGetVariableValue(context.TaskContext.Scope, varRef, out var resolved))
            {
                val = resolved;
            }
            bound[ordinal] = val;
        }

        for (var ordinal = 0; ordinal < paramNames.Count; ordinal++)
        {
            if (!bound.TryGetValue(ordinal, out var val)) continue;
            var p = cmd.CreateParameter();
            p.ParameterName = paramNames[ordinal];
            p.Value = val ?? DBNull.Value;
            cmd.Parameters.Add(p);
        }
    }

    private static int TryParseParameterOrdinal(string paramSpec, int fallbackOrdinal)
    {
        if (string.IsNullOrWhiteSpace(paramSpec)) return fallbackOrdinal;
        var colon = paramSpec.IndexOf(':');
        var namePart = (colon >= 0 ? paramSpec[..colon] : paramSpec).Trim();
        if (namePart.StartsWith("@", StringComparison.Ordinal)) namePart = namePart[1..];
        if (namePart.StartsWith("Parameter", StringComparison.OrdinalIgnoreCase))
        {
            namePart = namePart["Parameter".Length..];
        }
        return int.TryParse(namePart, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var parsed) && parsed >= 0
            ? parsed
            : fallbackOrdinal;
    }
}
