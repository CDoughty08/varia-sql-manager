using System.Data;
using System.Data.Common;
using System.Globalization;
using Microsoft.Data.SqlClient;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Engine.DataFlow.Destinations;
using Varia.Ssis.Engine.Tasks;

namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Lookup transform:
/// - <c>FullCache</c> (0): pre-loads the entire reference dataset into memory and matches keys using
///   **strict ordinal case-sensitive** equality (<see cref="StringComparer.Ordinal"/>) matching SSIS's
///   native in-memory Lookup cache semantics!
/// - <c>PartialCache</c> (1) and <c>NoCache</c> (2): delegates key lookups to SQL Server's native collation
///   via parameterized queries (<see cref="TsqlParameterRewriter"/>), with bounded LRU-style cache in PartialCache mode.
/// - Supports <c>Match</c>, <c>NoMatch</c> (<c>RedirectRowsToNoMatchOutput</c>), and <c>Error</c> outputs,
///   plus both copy-new-column and replace-existing-column reference mappings.
/// </summary>
public sealed class LookupOperator : IPipelineOperator
{
    private const int CacheFull = 0;
    private const int CachePartial = 1;
    private const int CacheNone = 2;

    private const int NoMatchFailOrError = 0;
    private const int NoMatchRedirectToNoMatch = 1;

    private sealed record JoinKeyBinding(int InputOrdinal, string ReferenceColumnName);
    private sealed record CopyColBinding(
        int OutputOrdinal,
        string ReferenceColumnName,
        PipelineErrorDisposition ExplicitErrorDisposition,
        PipelineErrorDisposition ExplicitTruncationDisposition);

    private sealed class OrdinalKey : IEquatable<OrdinalKey>
    {
        private readonly object?[] _values;
        private readonly int _hash;

        public OrdinalKey(object?[] values)
        {
            _values = values;
            var hc = new HashCode();
            for (var i = 0; i < values.Length; i++)
            {
                hc.Add(PipelineValueComparer.GetCanonicalHashCode(values[i], ignoreCase: false));
            }
            _hash = hc.ToHashCode();
        }

        public bool Equals(OrdinalKey? other)
        {
            if (other is null || other._values.Length != _values.Length) return false;
            for (var i = 0; i < _values.Length; i++)
            {
                var a = _values[i];
                var b = other._values[i];
                if (a is null && b is null) continue;
                if (a is null || b is null) return false;
                if (a is string sa && b is string sb)
                {
                    // Strict ordinal case-sensitive parity for SSIS FullCache!
                    if (!string.Equals(sa, sb, StringComparison.Ordinal)) return false;
                    continue;
                }
                if (PipelineValueComparer.CompareNonNullValues(a, b, ignoreCase: false) != 0) return false;
            }
            return true;
        }

        public override bool Equals(object? obj) => obj is OrdinalKey k && Equals(k);
        public override int GetHashCode() => _hash;
    }

    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        if (input is null) return 0;

        var matchOut = context.Outputs.FirstOrDefault(o =>
            !o.Output.IsErrorOut
            && !o.Output.Name.Contains("No Match", StringComparison.OrdinalIgnoreCase))?.Channel;
        var noMatchOut = context.Outputs.FirstOrDefault(o =>
            !o.Output.IsErrorOut
            && o.Output.Name.Contains("No Match", StringComparison.OrdinalIgnoreCase))?.Channel;
        var errorOut = context.GetErrorOutput();

        var cacheType = context.GetIntProperty("CacheType", CacheFull);
        var noMatchBehavior = context.GetIntProperty("NoMatchBehavior", noMatchOut is not null ? NoMatchRedirectToNoMatch : NoMatchFailOrError);
        var sqlCommand = context.GetProperty("SqlCommand") ?? string.Empty;
        var sqlCommandParam = context.GetProperty("SqlCommandParam") ?? string.Empty;
        var parameterMapRaw = context.GetProperty("ParameterMap");
        var commandTimeout = context.GetIntProperty("CommandTimeout", 0);

        var matchSchema = matchOut?.Schema ?? input.Schema;
        var noMatchSchema = noMatchOut?.Schema ?? input.Schema;
        var errSchema = errorOut?.Schema ?? input.Schema.WithErrorOutputColumns();

        var matchBaseMap = PipelineBatch.BuildColumnMap(input.Schema, matchSchema);
        var noMatchMap = PipelineBatch.BuildColumnMap(input.Schema, noMatchSchema);
        var errMap = errorOut is not null ? PipelineBatch.BuildColumnMap(input.Schema, errSchema) : null;

        var joinKeys = ExtractJoinKeys(context, input.Schema);
        var copyCols = ExtractCopyColumns(context, matchSchema);
        // P1-54: Honor ParameterMap (#lineageId;#lineageId;) for NoCache / PartialCache positional parameter binding.
        var paramOrdinals = ResolveParameterOrdinals(parameterMapRaw, input.Schema, joinKeys);

        var primaryInputDef = context.Component.Inputs.FirstOrDefault();
        var matchOutDef = context.Component.Outputs.FirstOrDefault(o =>
            !o.IsErrorOut && !o.Name.Contains("No Match", StringComparison.OrdinalIgnoreCase));
        var matchErrDispRaw = matchOutDef?.UnknownAttributes
            .FirstOrDefault(a => a.Key.LocalName.Equals("errorRowDisposition", StringComparison.OrdinalIgnoreCase)).Value;
        var matchErrDisp = !string.IsNullOrWhiteSpace(matchErrDispRaw)
            ? PipelineTypeConverter.ParseDisposition(matchErrDispRaw, PipelineErrorDisposition.NotUsed)
            : PipelineErrorDisposition.NotUsed;
        var errDisp = matchErrDisp != PipelineErrorDisposition.NotUsed
            ? matchErrDisp
            : PipelineTypeConverter.ParseDisposition(primaryInputDef?.ErrorRowDisposition);

        var (conn, isRetained, _) = await context.OpenDbConnectionAsync("OleDbConnection", cancellationToken).ConfigureAwait(false);
        try
        {
            Dictionary<OrdinalKey, object?[]>? fullCache = null;
            Dictionary<OrdinalKey, object?[]?>? partialCache = null;
            const int MaxPartialCacheEntries = 50_000;
            var maxFullCacheBytes = Math.Max(64L * 1024, context.SpillMemoryBudgetBytes);

            DbCommand? preparedLookupCmd = null;
            DbParameter[]? preparedLookupParams = null;

            if (cacheType == CacheFull && joinKeys.Count == 1
                && input.Schema[joinKeys[0].InputOrdinal].DataType.Kind is SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.I4 or SsisDataTypeKind.I8)
            {
                // P3 Fast Path: Single-key FullCache with typed Dictionary + pre-converted reference columns + zero-copy ShareAs when all rows in a batch match!
                // If reference key metadata is incompatible, the already-open reader is handed directly to LoadFullCacheFromReaderAsync so sqlCommand runs strictly once.
                var (fastMatched, fallbackCache) = await TryExecuteSingleKeyFullCacheAsync(
                    conn, sqlCommand, joinKeys, copyCols, commandTimeout, maxFullCacheBytes,
                    input, matchOut, noMatchOut, errorOut, matchSchema, noMatchSchema, errSchema,
                    matchBaseMap, noMatchMap, errMap, noMatchBehavior, errDisp, context, cancellationToken).ConfigureAwait(false);
                if (fastMatched.HasValue)
                {
                    return fastMatched.Value;
                }
                fullCache = fallbackCache;
            }

            if (cacheType == CacheFull)
            {
                fullCache ??= await LoadFullCacheAsync(
                    conn,
                    sqlCommand,
                    joinKeys,
                    copyCols,
                    commandTimeout,
                    maxFullCacheBytes,
                    context.Component.Name,
                    cancellationToken).ConfigureAwait(false);
            }
            else
            {
                if (cacheType == CachePartial)
                {
                    partialCache = new Dictionary<OrdinalKey, object?[]?>();
                }

                // P1-54: Pre-rewrite SqlCommandParam ONCE outside the row loop and reuse a prepared DbCommand + parameters.
                var querySql = !string.IsNullOrWhiteSpace(sqlCommandParam)
                    ? sqlCommandParam
                    : BuildParamLookupSql(sqlCommand, joinKeys);
                var rewritten = TsqlParameterRewriter.RewritePositionalParameters(querySql);

                preparedLookupCmd = conn.CreateCommand();
                if (commandTimeout >= 0) preparedLookupCmd.CommandTimeout = commandTimeout;
                preparedLookupCmd.CommandText = rewritten.RewrittenSql;
                var paramCount = Math.Min(paramOrdinals.Length, rewritten.ParameterNames.Count);
                preparedLookupParams = new DbParameter[paramCount];
                for (var i = 0; i < paramCount; i++)
                {
                    var p = preparedLookupCmd.CreateParameter();
                    p.ParameterName = rewritten.ParameterNames[i];
                    preparedLookupCmd.Parameters.Add(p);
                    preparedLookupParams[i] = p;
                }
            }

            try
            {
                var batchCap = context.ComputeBatchCapacity(matchSchema);
                var matchBatch = matchOut is not null ? new PipelineBatch(matchSchema, batchCap) : null;
                var noMatchBatch = noMatchOut is not null ? new PipelineBatch(noMatchSchema, batchCap) : null;
                var errBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(batchCap, 2_048)) : null;

                var convertedCopyVals = new object?[copyCols.Count];
                var hasCopyVal = new bool[copyCols.Count];
                var keyCount = cacheType == CacheFull ? joinKeys.Count : paramOrdinals.Length;
                var probeKeyVals = new object?[keyCount];

                long matchedCount = 0;

                await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    for (var r = 0; r < inBatch.RowCount; r++)
                    {
                        var hasNullKey = false;
                        for (var k = 0; k < keyCount; k++)
                        {
                            var ord = cacheType == CacheFull ? joinKeys[k].InputOrdinal : paramOrdinals[k];
                            var v = ord >= 0 && ord < inBatch.Columns.Length && !inBatch.Columns[ord].IsNull(r)
                                ? inBatch.Columns[ord].GetValueAsObject(r)
                                : null;
                            if (v is null) hasNullKey = true;
                            probeKeyVals[k] = v;
                        }

                        object?[]? refRow = null;
                        if (!hasNullKey)
                        {
                            if (cacheType == CacheFull)
                            {
                                fullCache!.TryGetValue(new OrdinalKey(probeKeyVals), out refRow);
                            }
                            else
                            {
                                var probeKey = cacheType == CachePartial ? new OrdinalKey(probeKeyVals) : null;
                                if (probeKey is not null && partialCache!.TryGetValue(probeKey, out var cached))
                                {
                                    refRow = cached;
                                }
                                else
                                {
                                    refRow = await QueryReferenceRowPreparedAsync(
                                        preparedLookupCmd!,
                                        preparedLookupParams!,
                                        probeKeyVals,
                                        copyCols,
                                        cancellationToken).ConfigureAwait(false);
                                    if (probeKey is not null && partialCache!.Count < MaxPartialCacheEntries)
                                    {
                                        // Clone probeKeyVals only when inserting a new entry into PartialCache.
                                        var storedKeyVals = new object?[keyCount];
                                        Array.Copy(probeKeyVals, storedKeyVals, keyCount);
                                        partialCache[new OrdinalKey(storedKeyVals)] = refRow;
                                    }
                                }
                            }
                        }

                        if (refRow is not null)
                        {
                            // P1-54: Convert all output reference columns BEFORE appending to matchBatch and route
                            // conversion / truncation failures through ErrorDispositionEngine.
                            var redirected = false;
                            var redirectErrCode = 0;
                            var redirectErrCol = 0;

                            for (var c = 0; c < copyCols.Count; c++)
                            {
                                var cc = copyCols[c];
                                if (c >= refRow.Length || ReferenceEquals(refRow[c], MissingColumnSentinel))
                                {
                                    hasCopyVal[c] = false;
                                    convertedCopyVals[c] = null;
                                    continue;
                                }

                                var rv = refRow[c];
                                hasCopyVal[c] = true;
                                var targetCol = matchSchema[cc.OutputOrdinal];
                                var conv = PipelineTypeConverter.ConvertValue(rv, targetCol.DataType);
                                if (!conv.Succeeded)
                                {
                                    var colErrDisp = cc.ExplicitErrorDisposition != PipelineErrorDisposition.NotUsed
                                        ? cc.ExplicitErrorDisposition
                                        : errDisp;
                                    var decision = ErrorDispositionEngine.Evaluate(
                                        colErrDisp,
                                        isTruncation: false,
                                        conv.ErrorCode,
                                        targetCol.NumericLineageId,
                                        context.Component.Name,
                                        conv.ErrorMessage ?? $"Lookup output column '{targetCol.Name}' conversion failed.",
                                        hasErrorOutput: errorOut is not null);
                                    if (decision.Action == ErrorRowAction.RedirectToError)
                                    {
                                        redirected = true;
                                        redirectErrCode = decision.ErrorCode;
                                        redirectErrCol = decision.ErrorColumn;
                                        break;
                                    }
                                    convertedCopyVals[c] = null;
                                }
                                else if (conv.Truncated)
                                {
                                    var colTruncDisp = cc.ExplicitTruncationDisposition != PipelineErrorDisposition.NotUsed
                                        ? cc.ExplicitTruncationDisposition
                                        : errDisp;
                                    var decision = ErrorDispositionEngine.Evaluate(
                                        colTruncDisp,
                                        isTruncation: true,
                                        ErrorDispositionEngine.TruncationErrorCode,
                                        targetCol.NumericLineageId,
                                        context.Component.Name,
                                        $"Lookup output column '{targetCol.Name}' value truncated to {targetCol.DataType.ToSsisString()}.",
                                        hasErrorOutput: errorOut is not null);
                                    if (decision.Action == ErrorRowAction.RedirectToError)
                                    {
                                        redirected = true;
                                        redirectErrCode = decision.ErrorCode;
                                        redirectErrCol = decision.ErrorColumn;
                                        break;
                                    }
                                    convertedCopyVals[c] = conv.Value;
                                }
                                else
                                {
                                    convertedCopyVals[c] = conv.Value;
                                }
                            }

                            if (redirected)
                            {
                                if (errorOut is not null && errBatch is not null && errMap is not null)
                                {
                                    ErrorDispositionEngine.AppendErrorRow(errBatch, inBatch, r, errMap, redirectErrCode, redirectErrCol);
                                    if (errBatch.IsFull)
                                    {
                                        await errorOut.WriteBatchAsync(errBatch, cancellationToken).ConfigureAwait(false);
                                        errBatch = new PipelineBatch(errSchema, Math.Min(batchCap, 2_048));
                                    }
                                }
                                continue;
                            }

                            matchedCount++;
                            if (matchBatch is not null && matchOut is not null)
                            {
                                var dstRow = matchBatch.AppendRowCopy(inBatch, r, matchBaseMap);
                                for (var c = 0; c < copyCols.Count; c++)
                                {
                                    if (hasCopyVal[c])
                                    {
                                        matchBatch.SetCellValueAndUpdateEstimate(copyCols[c].OutputOrdinal, dstRow, convertedCopyVals[c]);
                                    }
                                }
                                if (matchBatch.IsFull)
                                {
                                    await matchOut.WriteBatchAsync(matchBatch, cancellationToken).ConfigureAwait(false);
                                    matchBatch = new PipelineBatch(matchSchema, batchCap);
                                }
                            }
                        }
                        else if (noMatchBehavior == NoMatchRedirectToNoMatch && noMatchOut is not null && noMatchBatch is not null)
                        {
                            noMatchBatch.AppendRowCopy(inBatch, r, noMatchMap);
                            if (noMatchBatch.IsFull)
                            {
                                await noMatchOut.WriteBatchAsync(noMatchBatch, cancellationToken).ConfigureAwait(false);
                                noMatchBatch = new PipelineBatch(noMatchSchema, batchCap);
                            }
                        }
                        else if (noMatchBehavior == NoMatchRedirectToNoMatch)
                        {
                            // Drop unmatched row silently when NoMatch output is unconnected.
                        }
                        else
                        {
                            var decision = ErrorDispositionEngine.Evaluate(
                                errDisp,
                                isTruncation: false,
                                ErrorDispositionEngine.LookupNoMatchErrorCode,
                                errorColumnLineageId: 0,
                                context.Component.Name,
                                "Row yielded no match during Lookup.",
                                hasErrorOutput: errorOut is not null);

                            if (decision.Action == ErrorRowAction.RedirectToError && errorOut is not null && errBatch is not null && errMap is not null)
                            {
                                ErrorDispositionEngine.AppendErrorRow(errBatch, inBatch, r, errMap, decision.ErrorCode, decision.ErrorColumn);
                                if (errBatch.IsFull)
                                {
                                    await errorOut.WriteBatchAsync(errBatch, cancellationToken).ConfigureAwait(false);
                                    errBatch = new PipelineBatch(errSchema, Math.Min(batchCap, 2_048));
                                }
                            }
                            else if (decision.Action == ErrorRowAction.IgnoreAndNull && matchBatch is not null && matchOut is not null)
                            {
                                var dstRow = matchBatch.AppendRowCopy(inBatch, r, matchBaseMap);
                                for (var c = 0; c < copyCols.Count; c++)
                                {
                                    matchBatch.Columns[copyCols[c].OutputOrdinal].SetNull(dstRow);
                                }
                                if (matchBatch.IsFull)
                                {
                                    await matchOut.WriteBatchAsync(matchBatch, cancellationToken).ConfigureAwait(false);
                                    matchBatch = new PipelineBatch(matchSchema, batchCap);
                                }
                            }
                        }
                    }
                }

                if (matchOut is not null && matchBatch is not null)
                {
                    matchBatch.EndOfRowset = true;
                    await matchOut.WriteBatchAsync(matchBatch, cancellationToken).ConfigureAwait(false);
                }
                if (noMatchOut is not null && noMatchBatch is not null)
                {
                    noMatchBatch.EndOfRowset = true;
                    await noMatchOut.WriteBatchAsync(noMatchBatch, cancellationToken).ConfigureAwait(false);
                }
                if (errorOut is not null && errBatch is not null && errBatch.RowCount > 0)
                {
                    errBatch.EndOfRowset = true;
                    await errorOut.WriteBatchAsync(errBatch, cancellationToken).ConfigureAwait(false);
                }

                return matchedCount;
            }
            finally
            {
                if (preparedLookupCmd is not null)
                {
                    await preparedLookupCmd.DisposeAsync().ConfigureAwait(false);
                }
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

    private static readonly object MissingColumnSentinel = new();

    private static long EstimateValueBytes(object? v) => v switch
    {
        null => 8,
        string s => 24 + (long)s.Length * 2,
        byte[] b => 24 + b.Length,
        _ => 24,
    };

    private static async Task<Dictionary<OrdinalKey, object?[]>> LoadFullCacheAsync(
        DbConnection conn,
        string sqlCommand,
        IReadOnlyList<JoinKeyBinding> joinKeys,
        IReadOnlyList<CopyColBinding> copyCols,
        int commandTimeout,
        long maxCacheBytes,
        string componentName,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        if (commandTimeout >= 0) cmd.CommandTimeout = commandTimeout;
        cmd.CommandText = sqlCommand;
        using var cancelReg = ct.Register(() => { try { cmd.Cancel(); } catch { } });
        await using var reader = await cmd.ExecuteReaderAsync(CommandBehavior.Default, ct).ConfigureAwait(false);
        return await LoadFullCacheFromReaderAsync(reader, joinKeys, copyCols, maxCacheBytes, componentName, ct).ConfigureAwait(false);
    }

    private static async Task<Dictionary<OrdinalKey, object?[]>> LoadFullCacheFromReaderAsync(
        DbDataReader reader,
        IReadOnlyList<JoinKeyBinding> joinKeys,
        IReadOnlyList<CopyColBinding> copyCols,
        long maxCacheBytes,
        string componentName,
        CancellationToken ct)
    {
        var map = new Dictionary<OrdinalKey, object?[]>();

        // H-43: Resolve ONLY join-key and copied-column reader ordinals ONCE before scanning rows,
        // avoiding per-row Dictionary allocations and discarding unused reference columns.
        var readerColByName = new Dictionary<string, int>(reader.FieldCount, StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < reader.FieldCount; i++)
        {
            readerColByName.TryAdd(reader.GetName(i), i);
        }

        var joinOrdinals = new int[joinKeys.Count];
        for (var k = 0; k < joinKeys.Count; k++)
        {
            joinOrdinals[k] = readerColByName.TryGetValue(joinKeys[k].ReferenceColumnName, out var ord) ? ord : -1;
        }

        var copyOrdinals = new int[copyCols.Count];
        for (var c = 0; c < copyCols.Count; c++)
        {
            copyOrdinals[c] = readerColByName.TryGetValue(copyCols[c].ReferenceColumnName, out var ord) ? ord : -1;
        }

        long estimatedBytes = 0;
        var emptyCopyRow = Array.Empty<object?>();

        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            var keyVals = new object?[joinKeys.Count];
            long rowBytes = 96 + (joinKeys.Count * 8L);
            for (var k = 0; k < joinKeys.Count; k++)
            {
                var ord = joinOrdinals[k];
                var kv = ord >= 0 ? ReadReaderValue(reader, ord) : null;
                keyVals[k] = kv;
                rowBytes += EstimateValueBytes(kv);
            }

            var key = new OrdinalKey(keyVals);
            if (map.ContainsKey(key))
            {
                continue;
            }

            object?[] copyVals;
            if (copyCols.Count == 0)
            {
                copyVals = emptyCopyRow;
            }
            else
            {
                copyVals = new object?[copyCols.Count];
                rowBytes += 32 + (copyCols.Count * 8L);
                for (var c = 0; c < copyCols.Count; c++)
                {
                    var ord = copyOrdinals[c];
                    if (ord < 0)
                    {
                        copyVals[c] = MissingColumnSentinel;
                    }
                    else
                    {
                        var cv = ReadReaderValue(reader, ord);
                        copyVals[c] = cv;
                        rowBytes += EstimateValueBytes(cv);
                    }
                }
            }

            estimatedBytes += rowBytes;
            if (estimatedBytes > maxCacheBytes)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.MemoryBudgetExceeded,
                    $"Lookup '{componentName}' FullCache exceeded memory budget ({estimatedBytes} bytes > limit {maxCacheBytes} bytes). Reduce reference query columns/rows or switch to PartialCache/NoCache.");
            }

            map.Add(key, copyVals);
        }

        return map;
    }

    private static async Task<object?[]?> QueryReferenceRowPreparedAsync(
        DbCommand cmd,
        DbParameter[] parameters,
        object?[] keyVals,
        IReadOnlyList<CopyColBinding> copyCols,
        CancellationToken ct)
    {
        for (var i = 0; i < parameters.Length && i < keyVals.Length; i++)
        {
            OleDbDestinationOperator.BindParameterValue(parameters[i], keyVals[i]);
        }

        await using var reader = await cmd.ExecuteReaderAsync(CommandBehavior.SingleRow, ct).ConfigureAwait(false);
        if (!await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            return null;
        }

        if (copyCols.Count == 0)
        {
            return Array.Empty<object?>();
        }

        var readerColByName = new Dictionary<string, int>(reader.FieldCount, StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < reader.FieldCount; i++)
        {
            readerColByName.TryAdd(reader.GetName(i), i);
        }

        var copyVals = new object?[copyCols.Count];
        for (var c = 0; c < copyCols.Count; c++)
        {
            copyVals[c] = readerColByName.TryGetValue(copyCols[c].ReferenceColumnName, out var ord)
                ? ReadReaderValue(reader, ord)
                : MissingColumnSentinel;
        }
        return copyVals;
    }

    private static int[] ResolveParameterOrdinals(
        string? parameterMapRaw,
        PipelineSchema inputSchema,
        IReadOnlyList<JoinKeyBinding> joinKeys)
    {
        if (!string.IsNullOrWhiteSpace(parameterMapRaw))
        {
            var tokens = parameterMapRaw.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
            var resolved = new List<int>(tokens.Length);
            foreach (var raw in tokens)
            {
                var token = raw.Trim().Trim('"');
                if (token.StartsWith('#')) token = token[1..];
                if (token.Length == 0) continue;
                if (inputSchema.TryResolveOrdinal(token, token, out var ord))
                {
                    resolved.Add(ord);
                }
            }
            if (resolved.Count > 0)
            {
                return [.. resolved];
            }
        }

        var fallback = new int[joinKeys.Count];
        for (var i = 0; i < joinKeys.Count; i++)
        {
            fallback[i] = joinKeys[i].InputOrdinal;
        }
        return fallback;
    }

    private static object? ReadReaderValue(DbDataReader reader, int ordinal)
    {
        if (reader.IsDBNull(ordinal)) return null;
        if (reader is SqlDataReader sqlReader && reader.GetFieldType(ordinal) == typeof(decimal))
        {
            return sqlReader.GetSqlDecimal(ordinal);
        }
        return reader.GetValue(ordinal);
    }

    private static string BuildParamLookupSql(string baseSql, IReadOnlyList<JoinKeyBinding> joinKeys)
    {
        var cleanBase = baseSql.Trim().TrimEnd(';').TrimEnd();
        if (joinKeys.Count == 0)
        {
            return $"SELECT * FROM ({cleanBase}) AS [refTable]";
        }
        var whereClauses = joinKeys.Select(k => $"[refTable].{SqlIdentifierQuoter.QuoteColumn(k.ReferenceColumnName, useDoubleQuotes: false)} = ?");
        return $"SELECT * FROM ({cleanBase}) AS [refTable] WHERE {string.Join(" AND ", whereClauses)}";
    }

    private static List<JoinKeyBinding> ExtractJoinKeys(PipelineOperatorContext context, PipelineSchema inputSchema)
    {
        var list = new List<JoinKeyBinding>();
        var primaryIn = context.Component.Inputs.FirstOrDefault();
        if (primaryIn is null) return list;

        foreach (var ic in primaryIn.InputColumns)
        {
            var refCol = PipelineOperatorContext.GetColumnProperty(ic, "JoinToReferenceColumn");
            if (string.IsNullOrWhiteSpace(refCol)) continue;
            if (inputSchema.TryResolveOrdinal(ic.LineageId, ic.CachedName ?? ic.Name, out var inOrd))
            {
                list.Add(new JoinKeyBinding(inOrd, refCol.Trim()));
            }
        }
        return list;
    }

    private static List<CopyColBinding> ExtractCopyColumns(PipelineOperatorContext context, PipelineSchema matchSchema)
    {
        var list = new List<CopyColBinding>();

        // 1. New columns added on Match output (<outputColumn><property name="CopyFromReferenceColumn">)
        var matchOutDef = context.Component.Outputs.FirstOrDefault(o =>
            !o.IsErrorOut && !o.Name.Contains("No Match", StringComparison.OrdinalIgnoreCase));
        if (matchOutDef is not null)
        {
            foreach (var oc in matchOutDef.OutputColumns)
            {
                var refCol = PipelineOperatorContext.GetColumnProperty(oc, "CopyFromReferenceColumn");
                if (string.IsNullOrWhiteSpace(refCol)) continue;
                if (matchSchema.TryResolveOrdinal(oc.LineageId, oc.Name, out var outOrd))
                {
                    var explicitErr = PipelineTypeConverter.ParseDisposition(
                        PipelineSchema.GetUnknownAttr(oc, "errorRowDisposition"),
                        PipelineErrorDisposition.NotUsed);
                    var explicitTrunc = PipelineTypeConverter.ParseDisposition(
                        PipelineSchema.GetUnknownAttr(oc, "truncationRowDisposition"),
                        PipelineErrorDisposition.NotUsed);
                    list.Add(new CopyColBinding(outOrd, refCol.Trim(), explicitErr, explicitTrunc));
                }
            }
        }

        // 2. Replaced input columns (<inputColumn><property name="CopyFromReferenceColumn">)
        var primaryIn = context.Component.Inputs.FirstOrDefault();
        if (primaryIn is not null)
        {
            foreach (var ic in primaryIn.InputColumns)
            {
                var refCol = PipelineOperatorContext.GetColumnProperty(ic, "CopyFromReferenceColumn");
                if (string.IsNullOrWhiteSpace(refCol)) continue;
                if (matchSchema.TryResolveOrdinal(ic.LineageId, ic.CachedName ?? ic.Name, out var outOrd))
                {
                    var explicitErr = PipelineTypeConverter.ParseDisposition(
                        PipelineSchema.GetUnknownAttr(ic, "errorRowDisposition"),
                        PipelineErrorDisposition.NotUsed);
                    var explicitTrunc = PipelineTypeConverter.ParseDisposition(
                        PipelineSchema.GetUnknownAttr(ic, "truncationRowDisposition"),
                        PipelineErrorDisposition.NotUsed);
                    list.Add(new CopyColBinding(outOrd, refCol.Trim(), explicitErr, explicitTrunc));
                }
            }
        }

        return list;
    }

    private static bool IsExactIntegerCompatibleFieldType(Type t) =>
        t == typeof(int) || t == typeof(long) || t == typeof(short) || t == typeof(byte)
        || t == typeof(sbyte) || t == typeof(ushort) || t == typeof(uint) || t == typeof(ulong)
        || t == typeof(decimal) || t == typeof(System.Data.SqlTypes.SqlDecimal);

    private static bool TryExtractExactInt32(object? raw, out int value)
    {
        switch (raw)
        {
            case int i:
                value = i;
                return true;
            case short s:
                value = s;
                return true;
            case byte b:
                value = b;
                return true;
            case sbyte sb:
                value = sb;
                return true;
            case ushort us:
                value = us;
                return true;
            case uint ui when ui <= int.MaxValue:
                value = (int)ui;
                return true;
            case long l when l is >= int.MinValue and <= int.MaxValue:
                value = (int)l;
                return true;
            case ulong ul when ul <= int.MaxValue:
                value = (int)ul;
                return true;
            case decimal d when decimal.Truncate(d) == d && d is >= int.MinValue and <= int.MaxValue:
                value = (int)d;
                return true;
            case System.Data.SqlTypes.SqlDecimal sd when !sd.IsNull:
            {
                var trunc = System.Data.SqlTypes.SqlDecimal.Truncate(sd, 0);
                if (trunc == sd && trunc >= new System.Data.SqlTypes.SqlDecimal(int.MinValue) && trunc <= new System.Data.SqlTypes.SqlDecimal(int.MaxValue))
                {
                    value = trunc.ToSqlInt32().Value;
                    return true;
                }
                value = 0;
                return false;
            }
            default:
                value = 0;
                return false;
        }
    }

    private static bool TryExtractExactInt64(object? raw, out long value)
    {
        switch (raw)
        {
            case long l:
                value = l;
                return true;
            case int i:
                value = i;
                return true;
            case short s:
                value = s;
                return true;
            case byte b:
                value = b;
                return true;
            case sbyte sb:
                value = sb;
                return true;
            case ushort us:
                value = us;
                return true;
            case uint ui:
                value = ui;
                return true;
            case ulong ul when ul <= long.MaxValue:
                value = (long)ul;
                return true;
            case decimal d when decimal.Truncate(d) == d && d is >= long.MinValue and <= long.MaxValue:
                value = (long)d;
                return true;
            case System.Data.SqlTypes.SqlDecimal sd when !sd.IsNull:
            {
                var trunc = System.Data.SqlTypes.SqlDecimal.Truncate(sd, 0);
                if (trunc == sd && trunc >= new System.Data.SqlTypes.SqlDecimal(long.MinValue) && trunc <= new System.Data.SqlTypes.SqlDecimal(long.MaxValue))
                {
                    value = trunc.ToSqlInt64().Value;
                    return true;
                }
                value = 0;
                return false;
            }
            default:
                value = 0;
                return false;
        }
    }

    private static async Task<(long? FastMatchedCount, Dictionary<OrdinalKey, object?[]>? FallbackCache)> TryExecuteSingleKeyFullCacheAsync(
        DbConnection conn,
        string sqlCommand,
        List<JoinKeyBinding> joinKeys,
        List<CopyColBinding> copyCols,
        int commandTimeout,
        long maxCacheBytes,
        PipelineChannel input,
        PipelineChannel? matchOut,
        PipelineChannel? noMatchOut,
        PipelineChannel? errorOut,
        PipelineSchema matchSchema,
        PipelineSchema noMatchSchema,
        PipelineSchema errSchema,
        int[] matchBaseMap,
        int[]? noMatchMap,
        int[]? errMap,
        int noMatchBehavior,
        PipelineErrorDisposition errDisp,
        PipelineOperatorContext context,
        CancellationToken ct)
    {
        var joinKey = joinKeys[0];
        var keyKind = input.Schema[joinKey.InputOrdinal].DataType.Kind;
        var copyColsCount = copyCols.Count;
        var copyRefOrds = new int[copyColsCount];
        Dictionary<string, int>? strMap = keyKind is SsisDataTypeKind.Str or SsisDataTypeKind.Wstr ? new Dictionary<string, int>(StringComparer.Ordinal) : null;
        Dictionary<int, int>? i4Map = keyKind == SsisDataTypeKind.I4 ? new Dictionary<int, int>() : null;
        Dictionary<long, int>? i8Map = keyKind == SsisDataTypeKind.I8 ? new Dictionary<long, int>() : null;

        // Pre-convert all copied reference columns into columnar typed lists ONCE during cache load.
        // Rows with conversion errors or truncations retain their raw value lazily so ErrorDispositionEngine
        // is evaluated only if an input row actually matches them (never aborting or re-executing the reference SQL!).
        var refRowCount = 0;
        var cap = 256;
        var refColArrays = new object?[]?[copyColsCount];
        var refI4Arrays = new int[]?[copyColsCount];
        var refI8Arrays = new long[]?[copyColsCount];
        var refStrArrays = new string?[]?[copyColsCount];
        var refNullFlags = new bool[]?[copyColsCount];
        bool[]? rowHasConvIssue = null;
        object?[]?[]? rawFallbackCols = null;

        void EnsureRefCap(int needed)
        {
            if (needed <= cap) return;
            cap = Math.Max(needed, cap * 2);
            for (var c = 0; c < copyColsCount; c++)
            {
                if (refNullFlags[c] is not null) Array.Resize(ref refNullFlags[c], cap);
                if (refI4Arrays[c] is not null) Array.Resize(ref refI4Arrays[c], cap);
                if (refI8Arrays[c] is not null) Array.Resize(ref refI8Arrays[c], cap);
                if (refStrArrays[c] is not null) Array.Resize(ref refStrArrays[c], cap);
                if (refColArrays[c] is not null) Array.Resize(ref refColArrays[c], cap);
                if (rawFallbackCols is not null && rawFallbackCols[c] is not null)
                {
                    Array.Resize(ref rawFallbackCols[c], cap);
                }
            }
            if (rowHasConvIssue is not null) Array.Resize(ref rowHasConvIssue, cap);
        }

        // Scope cmd, cancelReg, and reader strictly to cache loading so they are disposed BEFORE streaming input
        // batches (avoiding open-DataReader conflicts when RetainSameConnection=true is shared across components).
        {
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = sqlCommand;
            if (commandTimeout >= 0) cmd.CommandTimeout = commandTimeout;

            using var cancelReg = ct.Register(() =>
            {
                try { cmd.Cancel(); } catch { }
            });

            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            var readerColByName = new Dictionary<string, int>(reader.FieldCount, StringComparer.OrdinalIgnoreCase);
            for (var i = 0; i < reader.FieldCount; i++) readerColByName.TryAdd(reader.GetName(i), i);

            var keyRefOrd = readerColByName.TryGetValue(joinKey.ReferenceColumnName, out var ko) ? ko : -1;
            if (keyRefOrd < 0)
            {
                var fb = await LoadFullCacheFromReaderAsync(reader, joinKeys, copyCols, maxCacheBytes, context.Component.Name, ct).ConfigureAwait(false);
                return (null, fb);
            }

            // Verify reference key CLR type is strictly compatible BEFORE reading any rows;
            // on mismatch, consume the already-open reader into the general FullCache so sqlCommand runs strictly once.
            var keyRefType = reader.GetFieldType(keyRefOrd);
            var compatible = keyKind is SsisDataTypeKind.Str or SsisDataTypeKind.Wstr
                ? keyRefType == typeof(string)
                : IsExactIntegerCompatibleFieldType(keyRefType);
            if (!compatible)
            {
                var fb = await LoadFullCacheFromReaderAsync(reader, joinKeys, copyCols, maxCacheBytes, context.Component.Name, ct).ConfigureAwait(false);
                return (null, fb);
            }

            for (var c = 0; c < copyColsCount; c++)
            {
                copyRefOrds[c] = readerColByName.TryGetValue(copyCols[c].ReferenceColumnName, out var co) ? co : -1;
                if (copyRefOrds[c] < 0) continue;
                var targetKind = matchSchema[copyCols[c].OutputOrdinal].DataType.Kind;
                refNullFlags[c] = new bool[cap];
                if (targetKind == SsisDataTypeKind.I4) refI4Arrays[c] = new int[cap];
                else if (targetKind == SsisDataTypeKind.I8) refI8Arrays[c] = new long[cap];
                else if (targetKind is SsisDataTypeKind.Str or SsisDataTypeKind.Wstr) refStrArrays[c] = new string?[cap];
                else refColArrays[c] = new object?[cap];
            }

            long estimatedBytes = 0;
            while (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                ct.ThrowIfCancellationRequested();
                if (reader.IsDBNull(keyRefOrd)) continue;

                var rowIdx = refRowCount;
                long rowBytes = 64;
                if (strMap is not null)
                {
                    var rawK = ReadReaderValue(reader, keyRefOrd);
                    if (rawK is not string ks) continue;
                    if (!strMap.TryAdd(ks, rowIdx)) continue;
                    rowBytes += 24 + ks.Length * 2;
                }
                else if (i4Map is not null)
                {
                    var rawK = ReadReaderValue(reader, keyRefOrd);
                    if (!TryExtractExactInt32(rawK, out var ki)) continue;
                    if (!i4Map.TryAdd(ki, rowIdx)) continue;
                    rowBytes += 16;
                }
                else
                {
                    var rawK = ReadReaderValue(reader, keyRefOrd);
                    if (!TryExtractExactInt64(rawK, out var kl)) continue;
                    if (!i8Map!.TryAdd(kl, rowIdx)) continue;
                    rowBytes += 24;
                }

                refRowCount++;
                EnsureRefCap(refRowCount);

                for (var c = 0; c < copyColsCount; c++)
                {
                    var ord = copyRefOrds[c];
                    if (ord < 0) continue;
                    if (reader.IsDBNull(ord))
                    {
                        refNullFlags[c]![rowIdx] = true;
                        continue;
                    }
                    var targetCol = matchSchema[copyCols[c].OutputOrdinal];
                    var rawV = ReadReaderValue(reader, ord);
                    rowBytes += EstimateValueBytes(rawV);
                    var conv = PipelineTypeConverter.ConvertValue(rawV, targetCol.DataType);
                    if (!conv.Succeeded || conv.Truncated)
                    {
                        rowHasConvIssue ??= new bool[cap];
                        rowHasConvIssue[rowIdx] = true;
                        rawFallbackCols ??= new object?[copyColsCount][];
                        rawFallbackCols[c] ??= new object?[cap];
                        rawFallbackCols[c]![rowIdx] = rawV;
                        refNullFlags[c]![rowIdx] = true;
                        continue;
                    }
                    if (conv.Value is null)
                    {
                        refNullFlags[c]![rowIdx] = true;
                    }
                    else if (refI4Arrays[c] is not null) refI4Arrays[c]![rowIdx] = (int)conv.Value;
                    else if (refI8Arrays[c] is not null) refI8Arrays[c]![rowIdx] = (long)conv.Value;
                    else if (refStrArrays[c] is not null) refStrArrays[c]![rowIdx] = (string)conv.Value;
                    else refColArrays[c]![rowIdx] = conv.Value;
                }

                estimatedBytes += rowBytes;
                if (estimatedBytes > maxCacheBytes)
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.MemoryBudgetExceeded,
                        $"Lookup '{context.Component.Name}' FullCache exceeded memory budget ({estimatedBytes} bytes > limit {maxCacheBytes} bytes). Reduce reference query columns/rows or switch to PartialCache/NoCache.");
                }
            }
        }

        // Probe input batches with zero key boxing and zero-copy ShareAs when all rows match cleanly!
        var batchCap = context.ComputeBatchCapacity(matchSchema);
        var matchBatch = matchOut is not null ? new PipelineBatch(matchSchema, batchCap) : null;
        var noMatchBatch = noMatchOut is not null ? new PipelineBatch(noMatchSchema, batchCap) : null;
        var errBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(batchCap, 2_048)) : null;

        var copyTargetSet = new bool[matchSchema.Count];
        for (var c = 0; c < copyColsCount; c++)
        {
            if (copyRefOrds[c] >= 0) copyTargetSet[copyCols[c].OutputOrdinal] = true;
        }

        var matchedRefIndices = new int[10_000];
        var convertedFallbackVals = rowHasConvIssue is not null ? new object?[copyColsCount] : null;
        long matchedCount = 0;

        await foreach (var inBatch in input.Reader.ReadAllAsync(ct).ConfigureAwait(false))
        {
            ct.ThrowIfCancellationRequested();
            var rowCount = inBatch.RowCount;
            if (rowCount == 0 && !inBatch.EndOfRowset) continue;
            if (matchedRefIndices.Length < rowCount) matchedRefIndices = new int[rowCount];

            var keyCol = inBatch.Columns[joinKey.InputOrdinal];
            var allMatched = rowCount > 0;

            if (strMap is not null)
            {
                var arr = keyCol.StringArray!;
                for (var r = 0; r < rowCount; r++)
                {
                    if (!keyCol.IsNull(r) && strMap.TryGetValue(arr[r] ?? string.Empty, out var rIdx))
                    {
                        matchedRefIndices[r] = rIdx;
                        if (rowHasConvIssue is not null && rowHasConvIssue[rIdx]) allMatched = false;
                    }
                    else
                    {
                        matchedRefIndices[r] = -1;
                        allMatched = false;
                    }
                }
            }
            else if (i4Map is not null)
            {
                var arr = keyCol.I4Array!;
                for (var r = 0; r < rowCount; r++)
                {
                    if (!keyCol.IsNull(r) && i4Map.TryGetValue(arr[r], out var rIdx))
                    {
                        matchedRefIndices[r] = rIdx;
                        if (rowHasConvIssue is not null && rowHasConvIssue[rIdx]) allMatched = false;
                    }
                    else
                    {
                        matchedRefIndices[r] = -1;
                        allMatched = false;
                    }
                }
            }
            else
            {
                var arr = keyCol.I8Array!;
                for (var r = 0; r < rowCount; r++)
                {
                    if (!keyCol.IsNull(r) && i8Map!.TryGetValue(arr[r], out var rIdx))
                    {
                        matchedRefIndices[r] = rIdx;
                        if (rowHasConvIssue is not null && rowHasConvIssue[rIdx]) allMatched = false;
                    }
                    else
                    {
                        matchedRefIndices[r] = -1;
                        allMatched = false;
                    }
                }
            }

            if (allMatched && matchOut is not null)
            {
                // Flush any buffered partial matchBatch first to preserve order
                if (matchBatch is not null && matchBatch.RowCount > 0)
                {
                    matchBatch.RecomputeEstimatedBytes();
                    await matchOut.WriteBatchAsync(matchBatch, ct).ConfigureAwait(false);
                    matchBatch = new PipelineBatch(matchSchema, batchCap);
                }

                // Zero-copy ShareAs batch: share all upstream columns, populate only copied reference columns!
                var outCols = new PipelineColumnBuffer[matchSchema.Count];
                for (var c = 0; c < matchSchema.Count; c++)
                {
                    var srcOrd = matchBaseMap[c];
                    if (!copyTargetSet[c] && srcOrd >= 0 && srcOrd < inBatch.Columns.Length
                        && inBatch.Columns[srcOrd].Column.DataType.Equals(matchSchema[c].DataType))
                    {
                        outCols[c] = inBatch.Columns[srcOrd].ShareAs(matchSchema[c]);
                    }
                    else
                    {
                        var buf = new PipelineColumnBuffer(matchSchema[c], rowCount);
                        if (!copyTargetSet[c] && srcOrd >= 0 && srcOrd < inBatch.Columns.Length)
                        {
                            buf.CopyRangeFrom(0, inBatch.Columns[srcOrd], 0, rowCount);
                        }
                        outCols[c] = buf;
                    }
                }

                for (var c = 0; c < copyColsCount; c++)
                {
                    if (copyRefOrds[c] < 0) continue;
                    var dstCol = outCols[copyCols[c].OutputOrdinal];
                    var nulls = refNullFlags[c]!;
                    if (refI4Arrays[c] is int[] i4Vals)
                    {
                        for (var r = 0; r < rowCount; r++)
                        {
                            var ri = matchedRefIndices[r];
                            if (nulls[ri]) dstCol.SetNull(r);
                            else dstCol.SetInt32(r, i4Vals[ri]);
                        }
                    }
                    else if (refI8Arrays[c] is long[] i8Vals)
                    {
                        for (var r = 0; r < rowCount; r++)
                        {
                            var ri = matchedRefIndices[r];
                            if (nulls[ri]) dstCol.SetNull(r);
                            else dstCol.SetInt64(r, i8Vals[ri]);
                        }
                    }
                    else if (refStrArrays[c] is string?[] strVals)
                    {
                        for (var r = 0; r < rowCount; r++)
                        {
                            var ri = matchedRefIndices[r];
                            if (nulls[ri]) dstCol.SetNull(r);
                            else dstCol.SetString(r, strVals[ri]);
                        }
                    }
                    else
                    {
                        var objVals = refColArrays[c]!;
                        for (var r = 0; r < rowCount; r++)
                        {
                            var ri = matchedRefIndices[r];
                            if (nulls[ri]) dstCol.SetNull(r);
                            else dstCol.SetValueDirect(r, objVals[ri]);
                        }
                    }
                }

                var sharedBatch = new PipelineBatch(matchSchema, outCols, rowCount, rowCount, 0);
                sharedBatch.RecomputeEstimatedBytes();
                matchedCount += rowCount;
                await matchOut.WriteBatchAsync(sharedBatch, ct).ConfigureAwait(false);
                continue;
            }

            // Mixed match / no-match / conversion-issue batch
            for (var r = 0; r < rowCount; r++)
            {
                var ri = matchedRefIndices[r];
                if (ri >= 0)
                {
                    if (rowHasConvIssue is not null && rowHasConvIssue[ri])
                    {
                        var redirected = false;
                        var redirectErrCode = 0;
                        var redirectErrCol = 0;
                        for (var c = 0; c < copyColsCount; c++)
                        {
                            if (copyRefOrds[c] < 0)
                            {
                                convertedFallbackVals![c] = null;
                                continue;
                            }
                            var fallbackArr = rawFallbackCols?[c];
                            if (fallbackArr is not null && fallbackArr[ri] is not null)
                            {
                                var cc = copyCols[c];
                                var targetCol = matchSchema[cc.OutputOrdinal];
                                var conv = PipelineTypeConverter.ConvertValue(fallbackArr[ri], targetCol.DataType);
                                if (!conv.Succeeded)
                                {
                                    var colErrDisp = cc.ExplicitErrorDisposition != PipelineErrorDisposition.NotUsed
                                        ? cc.ExplicitErrorDisposition
                                        : errDisp;
                                    var decision = ErrorDispositionEngine.Evaluate(
                                        colErrDisp,
                                        isTruncation: false,
                                        conv.ErrorCode,
                                        targetCol.NumericLineageId,
                                        context.Component.Name,
                                        conv.ErrorMessage ?? $"Lookup output column '{targetCol.Name}' conversion failed.",
                                        hasErrorOutput: errorOut is not null);
                                    if (decision.Action == ErrorRowAction.RedirectToError)
                                    {
                                        redirected = true;
                                        redirectErrCode = decision.ErrorCode;
                                        redirectErrCol = decision.ErrorColumn;
                                        break;
                                    }
                                    convertedFallbackVals![c] = null;
                                }
                                else if (conv.Truncated)
                                {
                                    var colTruncDisp = cc.ExplicitTruncationDisposition != PipelineErrorDisposition.NotUsed
                                        ? cc.ExplicitTruncationDisposition
                                        : errDisp;
                                    var decision = ErrorDispositionEngine.Evaluate(
                                        colTruncDisp,
                                        isTruncation: true,
                                        ErrorDispositionEngine.TruncationErrorCode,
                                        targetCol.NumericLineageId,
                                        context.Component.Name,
                                        $"Lookup output column '{targetCol.Name}' value truncated to {targetCol.DataType.ToSsisString()}.",
                                        hasErrorOutput: errorOut is not null);
                                    if (decision.Action == ErrorRowAction.RedirectToError)
                                    {
                                        redirected = true;
                                        redirectErrCode = decision.ErrorCode;
                                        redirectErrCol = decision.ErrorColumn;
                                        break;
                                    }
                                    convertedFallbackVals![c] = conv.Value;
                                }
                                else
                                {
                                    convertedFallbackVals![c] = conv.Value;
                                }
                            }
                            else if (refNullFlags[c]![ri])
                            {
                                convertedFallbackVals![c] = null;
                            }
                            else if (refI4Arrays[c] is int[] i4Vals) convertedFallbackVals![c] = i4Vals[ri];
                            else if (refI8Arrays[c] is long[] i8Vals) convertedFallbackVals![c] = i8Vals[ri];
                            else if (refStrArrays[c] is string?[] strVals) convertedFallbackVals![c] = strVals[ri];
                            else convertedFallbackVals![c] = refColArrays[c]![ri];
                        }

                        if (redirected)
                        {
                            if (errorOut is not null && errBatch is not null && errMap is not null)
                            {
                                ErrorDispositionEngine.AppendErrorRow(errBatch, inBatch, r, errMap, redirectErrCode, redirectErrCol);
                                if (errBatch.IsFull)
                                {
                                    await errorOut.WriteBatchAsync(errBatch, ct).ConfigureAwait(false);
                                    errBatch = new PipelineBatch(errSchema, Math.Min(batchCap, 2_048));
                                }
                            }
                            continue;
                        }

                        matchedCount++;
                        if (matchBatch is not null && matchOut is not null)
                        {
                            var dstRow = matchBatch.AppendRowCopy(inBatch, r, matchBaseMap);
                            for (var c = 0; c < copyColsCount; c++)
                            {
                                if (copyRefOrds[c] < 0) continue;
                                matchBatch.SetCellValueAndUpdateEstimate(copyCols[c].OutputOrdinal, dstRow, convertedFallbackVals![c]);
                            }
                            if (matchBatch.IsFull)
                            {
                                matchBatch.RecomputeEstimatedBytes();
                                await matchOut.WriteBatchAsync(matchBatch, ct).ConfigureAwait(false);
                                matchBatch = new PipelineBatch(matchSchema, batchCap);
                            }
                        }
                        continue;
                    }

                    matchedCount++;
                    if (matchBatch is not null && matchOut is not null)
                    {
                        var dstRow = matchBatch.AppendRowCopy(inBatch, r, matchBaseMap);
                        for (var c = 0; c < copyColsCount; c++)
                        {
                            if (copyRefOrds[c] < 0) continue;
                            var dstCol = matchBatch.Columns[copyCols[c].OutputOrdinal];
                            if (refNullFlags[c]![ri]) dstCol.SetNull(dstRow);
                            else if (refI4Arrays[c] is int[] i4Vals) dstCol.SetInt32(dstRow, i4Vals[ri]);
                            else if (refI8Arrays[c] is long[] i8Vals) dstCol.SetInt64(dstRow, i8Vals[ri]);
                            else if (refStrArrays[c] is string?[] strVals) dstCol.SetString(dstRow, strVals[ri]);
                            else dstCol.SetValueDirect(dstRow, refColArrays[c]![ri]);
                        }
                        if (matchBatch.IsFull)
                        {
                            matchBatch.RecomputeEstimatedBytes();
                            await matchOut.WriteBatchAsync(matchBatch, ct).ConfigureAwait(false);
                            matchBatch = new PipelineBatch(matchSchema, batchCap);
                        }
                    }
                }
                else if (noMatchBehavior == NoMatchRedirectToNoMatch && noMatchOut is not null && noMatchBatch is not null)
                {
                    noMatchBatch.AppendRowCopy(inBatch, r, noMatchMap);
                    if (noMatchBatch.IsFull)
                    {
                        await noMatchOut.WriteBatchAsync(noMatchBatch, ct).ConfigureAwait(false);
                        noMatchBatch = new PipelineBatch(noMatchSchema, batchCap);
                    }
                }
                else if (noMatchBehavior == NoMatchRedirectToNoMatch)
                {
                    // Drop unmatched row silently when NoMatch output is unconnected.
                }
                else
                {
                    var decision = ErrorDispositionEngine.Evaluate(
                        errDisp,
                        isTruncation: false,
                        ErrorDispositionEngine.LookupNoMatchErrorCode,
                        errorColumnLineageId: 0,
                        context.Component.Name,
                        "Row yielded no match during Lookup.",
                        hasErrorOutput: errorOut is not null);

                    if (decision.Action == ErrorRowAction.RedirectToError && errorOut is not null && errBatch is not null && errMap is not null)
                    {
                        ErrorDispositionEngine.AppendErrorRow(errBatch, inBatch, r, errMap, decision.ErrorCode, decision.ErrorColumn);
                        if (errBatch.IsFull)
                        {
                            await errorOut.WriteBatchAsync(errBatch, ct).ConfigureAwait(false);
                            errBatch = new PipelineBatch(errSchema, Math.Min(batchCap, 2_048));
                        }
                    }
                    else if (decision.Action == ErrorRowAction.IgnoreAndNull && matchBatch is not null && matchOut is not null)
                    {
                        var dstRow = matchBatch.AppendRowCopy(inBatch, r, matchBaseMap);
                        for (var c = 0; c < copyColsCount; c++)
                        {
                            matchBatch.Columns[copyCols[c].OutputOrdinal].SetNull(dstRow);
                        }
                        if (matchBatch.IsFull)
                        {
                            matchBatch.RecomputeEstimatedBytes();
                            await matchOut.WriteBatchAsync(matchBatch, ct).ConfigureAwait(false);
                            matchBatch = new PipelineBatch(matchSchema, batchCap);
                        }
                    }
                }
            }
        }

        if (matchOut is not null && matchBatch is not null)
        {
            matchBatch.RecomputeEstimatedBytes();
            matchBatch.EndOfRowset = true;
            await matchOut.WriteBatchAsync(matchBatch, ct).ConfigureAwait(false);
        }
        if (noMatchOut is not null && noMatchBatch is not null)
        {
            noMatchBatch.EndOfRowset = true;
            await noMatchOut.WriteBatchAsync(noMatchBatch, ct).ConfigureAwait(false);
        }
        if (errorOut is not null && errBatch is not null && errBatch.RowCount > 0)
        {
            errBatch.EndOfRowset = true;
            await errorOut.WriteBatchAsync(errBatch, ct).ConfigureAwait(false);
        }

        return (matchedCount, null);
    }
}
