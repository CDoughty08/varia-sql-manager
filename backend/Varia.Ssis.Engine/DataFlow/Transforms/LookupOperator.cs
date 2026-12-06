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
    private sealed record CopyColBinding(int OutputOrdinal, string ReferenceColumnName);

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

        var matchSchema = matchOut?.Schema ?? input.Schema;
        var noMatchSchema = noMatchOut?.Schema ?? input.Schema;
        var errSchema = errorOut?.Schema ?? input.Schema.WithErrorOutputColumns();

        var matchBaseMap = PipelineBatch.BuildColumnMap(input.Schema, matchSchema);
        var noMatchMap = PipelineBatch.BuildColumnMap(input.Schema, noMatchSchema);
        var errMap = errorOut is not null ? PipelineBatch.BuildColumnMap(input.Schema, errSchema) : null;

        var joinKeys = ExtractJoinKeys(context, input.Schema);
        var copyCols = ExtractCopyColumns(context, matchSchema);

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
            Dictionary<OrdinalKey, Dictionary<string, object?>>? fullCache = null;
            Dictionary<OrdinalKey, Dictionary<string, object?>?>? partialCache = null;
            const int MaxPartialCacheEntries = 50_000;

            if (cacheType == CacheFull)
            {
                fullCache = await LoadFullCacheAsync(conn, sqlCommand, joinKeys, cancellationToken).ConfigureAwait(false);
            }
            else if (cacheType == CachePartial)
            {
                partialCache = new Dictionary<OrdinalKey, Dictionary<string, object?>?>();
            }

            var batchCap = context.ComputeBatchCapacity(matchSchema);
            var matchBatch = matchOut is not null ? new PipelineBatch(matchSchema, batchCap) : null;
            var noMatchBatch = noMatchOut is not null ? new PipelineBatch(noMatchSchema, batchCap) : null;
            var errBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(batchCap, 2_048)) : null;

            long matchedCount = 0;

            await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                cancellationToken.ThrowIfCancellationRequested();
                for (var r = 0; r < inBatch.RowCount; r++)
                {
                    var keyVals = new object?[joinKeys.Count];
                    var hasNullKey = false;
                    for (var k = 0; k < joinKeys.Count; k++)
                    {
                        var ord = joinKeys[k].InputOrdinal;
                        var v = ord >= 0 && !inBatch.Columns[ord].IsNull(r)
                            ? inBatch.Columns[ord].GetValueAsObject(r)
                            : null;
                        if (v is null) hasNullKey = true;
                        keyVals[k] = v;
                    }

                    Dictionary<string, object?>? refRow = null;
                    if (!hasNullKey)
                    {
                        if (cacheType == CacheFull)
                        {
                            fullCache!.TryGetValue(new OrdinalKey(keyVals), out refRow);
                        }
                        else
                        {
                            var cacheKey = cacheType == CachePartial ? new OrdinalKey(keyVals) : null;
                            if (cacheKey is not null && partialCache!.TryGetValue(cacheKey, out var cached))
                            {
                                refRow = cached;
                            }
                            else
                            {
                                refRow = await QueryReferenceRowAsync(conn, sqlCommand, sqlCommandParam, joinKeys, keyVals, cancellationToken).ConfigureAwait(false);
                                if (cacheKey is not null && partialCache!.Count < MaxPartialCacheEntries)
                                {
                                    partialCache[cacheKey] = refRow;
                                }
                            }
                        }
                    }

                    if (refRow is not null)
                    {
                        matchedCount++;
                        if (matchBatch is not null && matchOut is not null)
                        {
                            var dstRow = matchBatch.AppendRowCopy(inBatch, r, matchBaseMap);
                            for (var c = 0; c < copyCols.Count; c++)
                            {
                                var cc = copyCols[c];
                                if (refRow.TryGetValue(cc.ReferenceColumnName, out var rv))
                                {
                                    var conv = PipelineTypeConverter.ConvertValue(rv, matchSchema[cc.OutputOrdinal].DataType);
                                    matchBatch.SetCellValueAndUpdateEstimate(cc.OutputOrdinal, dstRow, conv.Succeeded ? conv.Value : rv);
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
            if (!isRetained)
            {
                await conn.DisposeAsync().ConfigureAwait(false);
            }
        }
    }

    private static async Task<Dictionary<OrdinalKey, Dictionary<string, object?>>> LoadFullCacheAsync(
        DbConnection conn,
        string sqlCommand,
        IReadOnlyList<JoinKeyBinding> joinKeys,
        CancellationToken ct)
    {
        var map = new Dictionary<OrdinalKey, Dictionary<string, object?>>();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sqlCommand;
        await using var reader = await cmd.ExecuteReaderAsync(CommandBehavior.Default, ct).ConfigureAwait(false);

        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            var row = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
            for (var i = 0; i < reader.FieldCount; i++)
            {
                row[reader.GetName(i)] = ReadReaderValue(reader, i);
            }

            var keyVals = new object?[joinKeys.Count];
            for (var k = 0; k < joinKeys.Count; k++)
            {
                row.TryGetValue(joinKeys[k].ReferenceColumnName, out var kv);
                keyVals[k] = kv;
            }

            map.TryAdd(new OrdinalKey(keyVals), row);
        }

        return map;
    }

    private static async Task<Dictionary<string, object?>?> QueryReferenceRowAsync(
        DbConnection conn,
        string sqlCommand,
        string sqlCommandParam,
        IReadOnlyList<JoinKeyBinding> joinKeys,
        object?[] keyVals,
        CancellationToken ct)
    {
        var querySql = !string.IsNullOrWhiteSpace(sqlCommandParam)
            ? sqlCommandParam
            : BuildParamLookupSql(sqlCommand, joinKeys);

        var rewritten = TsqlParameterRewriter.RewritePositionalParameters(querySql);

        await using var cmd = conn.CreateCommand();
        cmd.CommandText = rewritten.RewrittenSql;

        for (var i = 0; i < joinKeys.Count && i < rewritten.ParameterNames.Count; i++)
        {
            var p = cmd.CreateParameter();
            p.ParameterName = rewritten.ParameterNames[i];
            OleDbDestinationOperator.BindParameterValue(p, keyVals[i]);
            cmd.Parameters.Add(p);
        }

        await using var reader = await cmd.ExecuteReaderAsync(CommandBehavior.SingleRow, ct).ConfigureAwait(false);
        if (!await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            return null;
        }

        var row = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < reader.FieldCount; i++)
        {
            row[reader.GetName(i)] = ReadReaderValue(reader, i);
        }
        return row;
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
                    list.Add(new CopyColBinding(outOrd, refCol.Trim()));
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
                    list.Add(new CopyColBinding(outOrd, refCol.Trim()));
                }
            }
        }

        return list;
    }
}
