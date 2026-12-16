using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.BigQuery;

namespace Varia.Backend;

// Epochs are opaque, session-local capabilities for continuity only. Neither a server session id nor SQL goes on this wire.
internal sealed record QueryRunHints(string Session, bool Schema, string? ContextEpoch = null,
    bool? Guarded = null, string? EstimateEpoch = null);
internal sealed record QueryRunColumn(int Ordinal, string? Name, string? Type, bool? Nullable);
internal sealed record QueryRunProof(string QueryId, string Session, string ContextEpoch, string Kind, int Start, int End,
    uint? ResultId = null, QueryRunColumn[]? Schema = null, bool? JobVerified = null, bool? TotalVerified = null,
    bool? ColumnsTruncated = null);
internal sealed record RunStatement(string Kind, int Start, int End, int? Width = null);

/// <summary>The completed run is authoritative. No description calls, probes, row reads or text matching across runs.</summary>
internal static class QueryRunEvidence
{
    // Even with six JSON bytes per name character, 256 * (128 * 6 + 40 type bytes + 80 field bytes)
    // plus a bounded envelope fits the 256 KiB metadata allowance. No composite or arbitrary type strings.
    internal const int MaxColumns = 256;

    internal static string? Begin(QueryArgs args, bool established, string? epoch)
    {
        if (args.RunHints is not { Session.Length: > 0 and <= 7 } hints || hints.ContextEpoch is { Length: not 36 } || args.Parameters is not null || args.Preview is not null
            || args.Sql.Length > ResultNames.MaxParseChars || args.LineMap is { Count: > 1 }) return null;
        return hints.Session switch
        {
            "initial" when !established && !args.NoSession && hints.ContextEpoch is null => Guid.NewGuid().ToString(),
            "fresh" when !established && args.NoSession && hints.ContextEpoch is null => Guid.NewGuid().ToString(),
            "reuse" when established && !args.NoSession && epoch is not null && hints.ContextEpoch == epoch => epoch,
            _ => null
        };
    }

    internal static async Task<RunStatement?> SqlAsync(string sql, List<SqlBatch> batches, CancellationToken token)
    {
        if (batches is not [{ RepeatCount: 1, ParenDepth: <= ResultNames.MaxParenDepth } batch]
            || batch.Sql != sql || sql.Length > ResultNames.MaxParseChars || token.IsCancellationRequested) return null;
        try
        {
            return await ResultNames.OnParseThreadAsync<RunStatement?>(() =>
            {
                using var reader = new StringReader(sql);
                var fragment = new TSql180Parser(initialQuotedIdentifiers: true).Parse(reader, out var errors);
                if (errors.Count != 0 || token.IsCancellationRequested
                    || fragment is not TSqlScript { Batches: [{ Statements: [var only] }] }) return null;
                var start = only.StartOffset;
                var end = start + only.FragmentLength;
                if (only is InsertStatement or UpdateStatement or DeleteStatement or MergeStatement)
                    return new("dml", start, end);
                if (only is not SelectStatement { QueryExpression: QuerySpecification { ForClause: null } }
                    || ResultNames.Classify(only) is not (StatementClass.One, var width, _)) return null;
                return new("select", start, end, width);
            }, token).ConfigureAwait(false);
        }
        catch (Exception) { return null; } // An optional parse can never change a completed execution.
    }

    internal static RunStatement? GoogleSql(string sql, string? statement)
    {
        if (sql.Length > ResultNames.MaxParseChars || statement is not ("SELECT" or "INSERT" or "UPDATE" or "DELETE" or "MERGE")) return null;
        try
        {
            var scan = GoogleSqlScanner.ScanScript(sql);
            if (scan.Unbalanced || scan.Statements is not [var only] || only.Kind != statement) return null;
            return new(statement == "SELECT" ? "select" : "dml", only.StartOffset, only.EndOffset);
        }
        catch (Exception) { return null; }
    }

    internal static QueryRunProof? Finish(QueryArgs args, string? epoch, RunStatement? statement, List<ResultDescriptor> sets,
        int discarded, QueryRunColumn[]? columns, bool verifiedJob = false, long? reportedTotal = null, uint? clippedResultId = null)
    {
        if (args.RunHints is not { } hints || epoch is null || statement is null || statement.Start < 0
            || statement.End > args.Sql.Length || statement.End <= statement.Start) return null;
        var proof = new QueryRunProof(args.QueryId, hints.Session, epoch, statement.Kind, statement.Start, statement.End,
            JobVerified: verifiedJob ? true : null);
        // DML can return rows through OUTPUT or a trigger. Its execution summary never implies a result link.
        if (statement.Kind != "select" || discarded != 0 || args.DiscardResults
            || sets is not [{ Index: 0, Kind: "rows", State: "complete", Incomplete: false, BatchNumber: 1, Iteration: 1 } result]
            || result.Columns.Count == 0 || statement.Width is { } width && result.Columns.Count != width) return proof;
        // Exactly one SELECT and one data set prove the grid. Require uninterrupted provider ordinals for each observed facet.
        var clipped = result.ResultId > 0 && result.ResultId == clippedResultId;
        var schema = !clipped && hints.Schema && columns is { Length: > 0 and <= MaxColumns } && columns.Length == result.Columns.Count
            && !columns.Where((column, i) => column?.Ordinal != i + 1).Any() ? columns : null;
        // The descriptor can fall back to the first page's length when BigQuery omits the total.
        var totalVerified = reportedTotal is >= 0 and <= BigQueryLimits.MaxSafeInteger && reportedTotal == result.RowsTotal
            && reportedTotal == result.RowsRead && result.RowsStored <= result.RowsRead && result.RowsAvailable <= result.RowsRead;
        return proof with { ResultId = result.ResultId, Schema = schema, TotalVerified = totalVerified ? true : null,
            ColumnsTruncated = clipped ? true : null };
    }

    // Match the receipt schema exactly. Unlike a hint label, a column name can consist entirely of spaces.
    private static string? Name(string? name)
    {
        if (name is not { Length: > 0 and <= 128 }) return null;
        for (int at = 0; at < name.Length;)
        {
            if (!Rune.TryGetRuneAt(name, at, out var rune) || Rune.GetUnicodeCategory(rune) is
                UnicodeCategory.Control or UnicodeCategory.Format or UnicodeCategory.LineSeparator or UnicodeCategory.ParagraphSeparator)
                return null;
            at += rune.Utf16SequenceLength;
        }
        return name;
    }

    internal static QueryRunColumn SqlColumn(int ordinal, string name, string raw, int? size, bool isLong,
        int? precision, int? scale, bool? nullable)
    {
        var type = raw.Length <= 24 ? raw.ToLowerInvariant() : "";
        var display = type switch
        {
            "bit" or "tinyint" or "smallint" or "int" or "bigint" or "money" or "smallmoney" or "float" or "real" or "date"
                or "datetime" or "smalldatetime" or "uniqueidentifier" or "text" or "ntext" or "image" or "timestamp" or "sql_variant" => type,
            "decimal" or "numeric" when precision is >= 1 and <= 38 && scale is >= 0 && scale <= precision => $"{type}({precision},{scale})",
            "time" or "datetime2" or "datetimeoffset" when scale is >= 0 and <= 7 => $"{type}({scale})",
            "varchar" or "nvarchar" or "varbinary" when isLong && size is >= 1_073_741_823 => $"{type}(max)",
            "char" or "varchar" or "binary" or "varbinary" when !isLong && size is > 0 and <= 8000 => $"{type}({size})",
            "nchar" or "nvarchar" when !isLong && size is > 0 and <= 4000 => $"{type}({size})",
            _ => null
        };
        return new(ordinal, Name(name), display, nullable);
    }

    internal static bool MatchesPage(JsonElement page, string project, string jobId, string? location)
    {
        if (BigQueryJobHistory.Member(page, "jobReference") is not { } reference) return false;
        bool Matches(string key, string expected) => reference.TryGetProperty(key, out var value)
            && value.ValueKind == JsonValueKind.String && JsonMarshal.GetRawUtf8Value(value).Length <= expected.Length * 6 + 2
            && value.ValueEquals(expected);
        return Matches("projectId", project) && Matches("jobId", jobId)
            && (location is null ? !reference.TryGetProperty("location", out _) : Matches("location", location));
    }

    internal static QueryRunColumn[]? GoogleColumns(JsonElement? schema)
    {
        try { return ReadGoogleColumns(schema); }
        catch (InvalidOperationException) { return null; }
        catch (JsonException) { return null; }
    }

    private static QueryRunColumn[]? ReadGoogleColumns(JsonElement? schema)
    {
        if (schema is not { ValueKind: JsonValueKind.Object } root || !root.TryGetProperty("fields", out var fields)
            || fields.ValueKind != JsonValueKind.Array || fields.GetArrayLength() is not (> 0 and <= MaxColumns)) return null;
        var columns = new QueryRunColumn[fields.GetArrayLength()];
        var index = 0;
        foreach (var field in fields.EnumerateArray())
        {
            if (field.ValueKind != JsonValueKind.Object) return null;
            string? Read(string key, int max) => field.TryGetProperty(key, out var value)
                && value.ValueKind == JsonValueKind.String && JsonMarshal.GetRawUtf8Value(value).Length <= max * 6 + 2 ? value.GetString() : null;
            var mode = Read("mode", 8);
            bool? nullable = mode switch { "NULLABLE" => true, "REQUIRED" => false, _ => null };
            var raw = Read("type", 16);
            var type = nullable is null || field.TryGetProperty("fields", out _) || field.TryGetProperty("maxLength", out _)
                || field.TryGetProperty("precision", out _) || field.TryGetProperty("scale", out _) ? null : raw switch
            {
                "BOOLEAN" or "BOOL" => "BOOL",
                "INTEGER" or "INT64" => "INT64",
                "FLOAT" or "FLOAT64" => "FLOAT64",
                "NUMERIC" or "BIGNUMERIC" or "STRING" or "BYTES" or "DATE" or "DATETIME" or "TIME" or "TIMESTAMP" or "JSON" or "GEOGRAPHY" => raw,
                _ => null
            };
            // An unpaired surrogate in a JSON escape fails during GetString, before Name can inspect it.
            string? name;
            try { name = Name(Read("name", 128)); }
            catch (InvalidOperationException) { name = null; }
            catch (JsonException) { name = null; }
            columns[index] = new(index + 1, name, type, nullable);
            index++;
        }
        return columns;
    }
}
