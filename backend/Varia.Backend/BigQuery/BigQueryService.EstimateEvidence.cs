using Google.Apis.Bigquery.v2.Data;

namespace Varia.Backend.BigQuery;

internal sealed partial class BigQueryService
{
    /// <summary>Fresh requests do not borrow the tab's session. Session requests need the same defaults,
    /// connection binding and quiet queue on both sides of a dry run. These tokens never contain provider ids.</summary>
    internal string? HintEpoch(BigQueryConnection connection, string? tabId)
    {
        var binding = connection.Binding;
        if (tabId is null) return binding.Epoch;
        var absent = connection.AbsentEpoch;
        if (FindSession(tabId) is not { } session) return binding.Epoch + absent;
        return session.Connection == connection && session.StableHintEpoch() is { } epoch ? binding.Epoch + epoch : null;
    }

    /// <summary>Bound the entire output before it crosses IPC. Match dry-run.ts, allowing for worst-case
    /// JSON escaping per UTF-16 unit and every key, punctuation character and canonical type name.</summary>
    internal static BigQueryEstimateField[]? EstimateSchema(TableSchema? schema)
    {
        var remaining = 1024;
        var bytes = 256 * 1024;
        return Read(schema?.Fields, 1);

        BigQueryEstimateField[]? Read(IList<TableFieldSchema>? fields, int depth)
        {
            if (depth > BqNames.FieldDepth || fields is not { Count: > 0 } || fields.Count > remaining) return null;
            remaining -= fields.Count;
            var result = new BigQueryEstimateField[fields.Count];
            for (var i = 0; i < fields.Count; i++)
            {
                var field = fields[i];
                if (field?.Name is not { } name || !BqNames.IsColumn(name) || string.IsNullOrWhiteSpace(name) ||
                    (bytes -= 96 + name.Length * 6) < 0) return null;
                var mode = field.Mode ?? "NULLABLE";
                if (mode is not ("REQUIRED" or "NULLABLE" or "REPEATED")) return null;
                var type = field.Type switch
                {
                    "INTEGER" or "INT64" => "INT64",
                    "FLOAT" or "FLOAT64" => "FLOAT64",
                    "BOOLEAN" or "BOOL" => "BOOL",
                    "RECORD" or "STRUCT" => "STRUCT",
                    "DECIMAL" or "NUMERIC" => "NUMERIC",
                    "BIGDECIMAL" or "BIGNUMERIC" => "BIGNUMERIC",
                    "STRING" or "BYTES" or "DATE" or "TIME" or "TIMESTAMP" or "DATETIME" or "GEOGRAPHY" or "JSON" or "INTERVAL" => field.Type,
                    _ => null
                };
                if (type is null) return null;
                BigQueryEstimateField[]? nested = null;
                if (type == "STRUCT")
                {
                    nested = Read(field.Fields, depth + 1);
                    if (nested is null) return null;
                }
                else if (field.Fields is { Count: > 0 }) return null;
                result[i] = new(name, type, mode, nested);
            }
            return result;
        }
    }
}
