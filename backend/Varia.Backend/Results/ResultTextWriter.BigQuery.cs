using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Varia.Backend.Results;

internal sealed partial class ResultTextWriter
{
    // The result descriptor is display text, not trusted SQL. Rebuild only recognized constructors
    // and simple named fields. A cut or unsupported descriptor fails only if its column is copied.
    private sealed record InsertType(string Sql, InsertType? Element = null, List<(string Name, InsertType Type)>? Fields = null)
    {
        private static readonly InsertType Unsupported = new("");

        public static InsertType? ForColumn(ResultColumn column)
        {
            var type = column.DataType.Trim();
            if (!Regex.IsMatch(type, @"^(JSON|INTERVAL|GEOGRAPHY|RANGE|ARRAY|STRUCT|RECORD)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) return null;
            if (type.Length > 256) return Unsupported;
            var words = Regex.Matches(type, @"[A-Za-z0-9_]+|\S").Select(m => m.Value).ToArray();
            var at = 0;
            string Next() => at < words.Length ? words[at++] : "";

            InsertType? Read(int depth)
            {
                if (depth > 32) return null;
                var name = Next().ToUpperInvariant();
                if (name is "STRING" or "BYTES" or "NUMERIC" or "BIGNUMERIC" && at < words.Length && words[at] == "(")
                {
                    at++;
                    if (!Regex.IsMatch(Next(), @"^[0-9]+$")) return null;
                    if (name is "NUMERIC" or "BIGNUMERIC" && at < words.Length && words[at] == ",")
                    {
                        at++;
                        if (!Regex.IsMatch(Next(), @"^[0-9]+$")) return null;
                    }
                    if (Next() != ")") return null;
                }
                switch (name)
                {
                    case "ARRAY":
                        if (Next() != "<" || Read(depth + 1) is not { } element || Next() != ">" || element.Element is not null) return null;
                        return new($"ARRAY<{element.Sql}>", Element: element);
                    case "STRUCT":
                        if (Next() != "<") return null;
                        List<(string Name, InsertType Type)> fields = [];
                        while (true)
                        {
                            var field = Next();
                            if (field.Length == 0 || !(char.IsAsciiLetter(field[0]) || field[0] == '_')
                                || fields.Any(f => f.Name.Equals(field, StringComparison.OrdinalIgnoreCase))
                                || Read(depth + 1) is not { } child) return null;
                            fields.Add((field, child));
                            var separator = Next();
                            if (separator == ">") break;
                            if (separator != ",") return null;
                        }
                        var body = string.Join(", ", fields.Select(f => $"`{f.Name}` {f.Type.Sql}"));
                        return new($"STRUCT<{body}>", Fields: fields);
                    case "RANGE":
                        if (Next() != "<" || Next().ToUpperInvariant() is not ("DATE" or "DATETIME" or "TIMESTAMP") || Next() != ">") return null;
                        return new($"RANGE<{words[at - 2].ToUpperInvariant()}>");
                    case "JSON" when depth == 0: // Nested JSON null is indistinguishable from a SQL NULL in the grid.
                    case "STRING" or "BYTES" or "BOOL" or "INT64" or "FLOAT64" or "NUMERIC" or "BIGNUMERIC":
                    case "DATE" or "TIME" or "DATETIME" or "TIMESTAMP" or "GEOGRAPHY" or "INTERVAL":
                        return new(name);
                    default:
                        return null;
                }
            }

            var parsed = Read(0);
            return at == words.Length && parsed is not null ? parsed : Unsupported;
        }
    }

    private void WriteBigQueryInsert(InsertType type, ReadOnlySpan<byte> data, int column, bool truncated)
    {
        void Refuse()
        {
            var name = columns[column].Name;
            if (name.Length == 0) name = $"Column{column + 1}";
            throw new RequestException("INVALID_PARAMS", $"Cannot copy column '{name}' as a BigQuery INSERT. Select a complete value or convert this column to a scalar type.");
        }

        if (truncated || type.Sql.Length == 0) Refuse();
        if (type.Fields is null && type.Element is null)
        {
            WriteBigQueryScalar(type.Sql, data);
            return;
        }

        // REST and Arrow both store arrays and structs as JSON, with 64-bit integers and decimals
        // represented by strings. Never pass a nested value through a floating-point conversion.
        try
        {
            using var document = JsonDocument.Parse(data.ToArray());
            Member(type, document.RootElement);
        }
        catch (JsonException) { Refuse(); }

        void Member(InsertType item, JsonElement value)
        {
            if (value.ValueKind == JsonValueKind.Null) { Write("NULL"u8); return; }
            if (item.Element is { } element)
            {
                if (value.ValueKind != JsonValueKind.Array) Refuse();
                Write(Encoding.UTF8.GetBytes(item.Sql));
                Write("["u8);
                var first = true;
                foreach (var member in value.EnumerateArray())
                {
                    if (!first) Write(", "u8);
                    Member(element, member);
                    first = false;
                }
                Write("]"u8);
            }
            else if (item.Fields is { } fields)
            {
                if (value.ValueKind != JsonValueKind.Object || value.EnumerateObject().Count() != fields.Count) Refuse();
                Write(Encoding.UTF8.GetBytes(item.Sql));
                Write("("u8);
                for (var i = 0; i < fields.Count; i++)
                {
                    if (!value.TryGetProperty(fields[i].Name, out var member)) Refuse();
                    if (i > 0) Write(", "u8);
                    Member(fields[i].Type, member);
                }
                Write(")"u8);
            }
            else if (item.Sql == "BOOL")
            {
                if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) Refuse();
                Write(value.GetBoolean() ? "TRUE"u8 : "FALSE"u8);
            }
            else
            {
                if (value.ValueKind is not (JsonValueKind.String or JsonValueKind.Number)) Refuse();
                var text = value.ValueKind == JsonValueKind.String ? value.GetString()! : value.GetRawText();
                if (item.Sql == "INT64")
                {
                    if (!long.TryParse(text, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var integer)) Refuse();
                    Write(Encoding.UTF8.GetBytes(integer.ToString(CultureInfo.InvariantCulture)));
                }
                else WriteBigQueryScalar(item.Sql, Encoding.UTF8.GetBytes(text));
            }
        }
    }

    private void WriteBigQueryScalar(string sql, ReadOnlySpan<byte> data)
    {
        switch (sql)
        {
            case "STRING": WriteBigQueryString(output, data); return;
            case "JSON": Write("JSON "u8); WriteBigQueryString(output, data); return;
            case "RANGE<DATE>" or "RANGE<DATETIME>" or "RANGE<TIMESTAMP>":
                Write(Encoding.UTF8.GetBytes(sql)); Write(" "u8); WriteBigQueryString(output, data); return;
            case "GEOGRAPHY": Write("ST_GEOGFROMTEXT("u8); break;
            case "BYTES": Write("FROM_BASE64("u8); break;
            default: Write("CAST("u8); break;
        }
        WriteBigQueryString(output, data);
        if (sql is not ("GEOGRAPHY" or "BYTES"))
        {
            Write(" AS "u8);
            Write(Encoding.UTF8.GetBytes(sql));
        }
        Write(")"u8);
    }
}
