using System.Data;
using System.Data.Common;
using Microsoft.Data.SqlClient;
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

            if (cacheType == CacheFull)
            {
                fullCache = await LoadFullCacheAsync(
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
        var map = new Dictionary<OrdinalKey, object?[]>();
        await using var cmd = conn.CreateCommand();
        if (commandTimeout >= 0) cmd.CommandTimeout = commandTimeout;
        cmd.CommandText = sqlCommand;
        await using var reader = await cmd.ExecuteReaderAsync(CommandBehavior.Default, ct).ConfigureAwait(false);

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
}
