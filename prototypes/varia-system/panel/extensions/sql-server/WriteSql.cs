using System.Globalization;
using System.Linq.Expressions;
using System.Text;
using Panel.Sdk;

namespace SqlServer;

/// <summary>
/// The SQL that a load with these settings would send. No writer exists yet (S0-12), so this is what the mock of the
/// design shows, written out for the real table.
/// </summary>
internal static class WriteSql
{
    public static Shown Of(Draft<WriteToSqlServer> now)
    {
        var unknown = new List<string>();
        // A part that is missing stands in the text with a mark that no SQL has. Only a variable or C# is known during a run.
        string During<TValue>(string label, Expression<Func<WriteToSqlServer, TValue>> setting, string? fixedBut = null)
        {
            var runs = now.Written(setting) is not null;
            var part = $"«{label}: {(runs ? null : fixedBut) ?? now.Instead(setting)}»";
            if (runs) unknown.Add(part);
            return part;
        }

        var table = now.Known(s => s.Table, out var name) ? TableName.Quote(name) : During("Table", s => s.Table);
        var batch = now.Known(s => s.BatchSize, out var size) ? size.ToString(CultureInfo.InvariantCulture) : During("Batch size", s => s.BatchSize);
        var keep = now.Known(s => s.Identity, out var identity) ? identity == IdentityValues.Keep : (bool?)null;
        var identityPart = keep is null ? During("Identity column", s => s.Identity) : null;
        var locked = now.Known(s => s.LockTable, out var all) ? all : (bool?)null;
        var lockPart = locked is null ? During("Lock the whole table", s => s.LockTable) : null;
        var described = now.Described(s => s.Map);
        // Before the columns are read, nobody knows which ones a match by name would fill.
        var pairs = described is not null && now.Known(s => s.Map, out var map) ? map.Pairs : null;
        now.Known(s => s.Mode, out var mode);
        string TypeOf(string column) => described?.Items.FirstOrDefault(item => item.Name == column)?.Type ?? "«type»";

        var sql = new StringBuilder("-- 1. One transaction for the whole load\nSET XACT_ABORT ON;\nBEGIN TRANSACTION;\n\n");
        var step = 2;
        if (mode == LoadMode.Replace) sql.Append($"-- {step++}. Readers wait from here until the commit\nTRUNCATE TABLE {table};\n\n");

        if (mode == LoadMode.Merge)
        {
            var key = now.Known(s => s.Key, out var columns) && columns.Length > 0 ? columns : null;
            var on = key is null ? During("Key columns", s => s.Key) : string.Join(" AND ", key.Select(column => $"t.{TableName.Bracket(column)} = s.{TableName.Bracket(column)}"));
            var hints = string.Join(", ", new[] { "HOLDLOCK", locked == true ? "TABLOCK" : null, lockPart }.Where(hint => hint is not null));
            var identityInsert = keep == true && pairs?.Any(pair => described?.Items.Any(item => item.Name == pair.To && item.OpenIf is not null) == true) == true;
            sql.Append($"-- {step++}. Once for each batch of {batch} rows. @rows is the batch as one JSON text\n");
            if (identityInsert) sql.Append($"SET IDENTITY_INSERT {table} ON;\n");
            if (identityPart is not null) sql.Append($"-- {identityPart}\n");
            sql.Append($"MERGE {table} WITH ({hints}) AS t\nUSING (\n  SELECT {Names(pairs, "")} FROM OPENJSON(@rows) WITH (\n    {(pairs is null ? During("Column mapping", s => s.Map, "not read yet") : string.Join(",\n    ", pairs.Select(pair => $"{TableName.Bracket(pair.To)} {TypeOf(pair.To)} {Path(pair.From)}")))}\n  )\n) AS s ON {on}\n");
            var changed = pairs?.Where(pair => key?.Contains(pair.To) != true && described?.Items.Any(item => item.Name == pair.To && item.OpenIf is not null) != true).ToList();
            if (changed is { Count: > 0 }) sql.Append($"WHEN MATCHED THEN UPDATE SET {string.Join(", ", changed.Select(pair => $"t.{TableName.Bracket(pair.To)} = s.{TableName.Bracket(pair.To)}"))}\n");
            sql.Append($"WHEN NOT MATCHED BY TARGET THEN INSERT ({Names(pairs, "")}) VALUES ({Names(pairs, "s.")});\n");
            if (identityInsert) sql.Append($"SET IDENTITY_INSERT {table} OFF;\n");
        }
        else
        {
            var options = new[] { "CHECK_CONSTRAINTS", "FIRE_TRIGGERS", "KEEP_NULLS", keep == true ? "KEEPIDENTITY" : identityPart, locked == true ? "TABLOCK" : lockPart, $"ROWS_PER_BATCH = {batch}" };
            var columns = pairs is null ? During("Column mapping", s => s.Map, "not read yet") : string.Join(",\n  ", pairs.Select(pair => $"{TableName.Bracket(pair.To)} {TypeOf(pair.To)}"));
            sql.Append($"-- {step++}. Once for each batch of {batch} rows, as a bulk copy. The rows follow as a stream\nINSERT BULK {table} (\n  {columns}\n)\nWITH ({string.Join(", ", options.Where(option => option is not null))});\n");
        }
        sql.Append($"\n-- {step}. After Varia has said yes\nCOMMIT TRANSACTION;\n");
        return new(sql.ToString(), [.. unknown.Distinct()]);
    }

    private static string Names(IReadOnlyList<ColumnPair>? pairs, string prefix) => pairs is null ? "«Column mapping»" : string.Join(", ", pairs.Select(pair => prefix + TableName.Bracket(pair.To)));

    /// <summary>Where OPENJSON finds an incoming column in a row.</summary>
    private static string Path(string column) => $"N'$.\"{column.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("'", "''")}\"'";
}
