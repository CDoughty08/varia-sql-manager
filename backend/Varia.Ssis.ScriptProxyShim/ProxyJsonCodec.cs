using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;

namespace Varia.Ssis.ScriptProxyShim
{
    public sealed class ShimEventRecord
    {
        public string Severity { get; set; } = "information";
        public int Code { get; set; }
        public string SubComponent { get; set; } = string.Empty;
        public string Description { get; set; } = string.Empty;
    }

    public sealed class ShimConnectionDescriptor
    {
        public string Name { get; set; } = string.Empty;
        public string ConnectionString { get; set; } = string.Empty;
        public string CreationName { get; set; } = string.Empty;
    }

    public sealed class ShimTaskResultResponse
    {
        public int Result { get; set; }
        public Dictionary<string, object?> ModifiedVariables { get; } = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
        public List<ShimEventRecord> Events { get; } = new List<ShimEventRecord>();
    }

    public sealed class ShimComponentAckResponse
    {
        public Dictionary<string, object?> ModifiedVariables { get; } = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
        public List<ShimEventRecord> Events { get; } = new List<ShimEventRecord>();
    }

    /// <summary>
    /// Zero-dependency <c>net472</c> JSON wire codec for Tier B Script Task and Script Component control frames,
    /// matching <c>Varia.Ssis.ScriptSdk.ProxyWorkerHost</c> camelCase JSON contracts.
    /// </summary>
    public static class ProxyJsonCodec
    {
        private const int MaxParseDepth = 32;
        public const int MaxCollectionItems = 65_536;

        public static byte[] EncodeTaskExecuteRequest(
            string taskName,
            IReadOnlyDictionary<string, object?>? variables,
            IReadOnlyList<string>? readOnlyVariables,
            IReadOnlyList<ShimConnectionDescriptor>? connections)
        {
            var sb = new StringBuilder(512);
            sb.Append("{\"taskName\":");
            WriteString(sb, taskName ?? "ScriptTask");
            sb.Append(",\"variables\":");
            WriteVariableMap(sb, variables);
            sb.Append(",\"readOnlyVariables\":");
            WriteStringArray(sb, readOnlyVariables);
            sb.Append(",\"connections\":");
            WriteConnections(sb, connections);
            sb.Append('}');
            return Encoding.UTF8.GetBytes(sb.ToString());
        }

        public static byte[] EncodeComponentPreExecuteRequest(
            string componentName,
            IReadOnlyList<ShimColumnSchema>? inputColumns,
            IReadOnlyList<ShimColumnSchema>? outputColumns,
            IReadOnlyDictionary<string, object?>? variables,
            IReadOnlyList<string>? readOnlyVariables,
            IReadOnlyList<ShimConnectionDescriptor>? connections,
            bool isAsynchronousOutput,
            int batchSize)
        {
            var sb = new StringBuilder(1024);
            sb.Append("{\"componentName\":");
            WriteString(sb, componentName ?? "ScriptComponent");
            sb.Append(",\"inputColumns\":");
            WriteColumns(sb, inputColumns);
            sb.Append(",\"outputColumns\":");
            WriteColumns(sb, outputColumns);
            sb.Append(",\"variables\":");
            WriteVariableMap(sb, variables);
            sb.Append(",\"readOnlyVariables\":");
            WriteStringArray(sb, readOnlyVariables);
            sb.Append(",\"connections\":");
            WriteConnections(sb, connections);
            sb.Append(",\"isAsynchronousOutput\":");
            sb.Append(isAsynchronousOutput ? "true" : "false");
            sb.Append(",\"batchSize\":");
            sb.Append(batchSize.ToString(CultureInfo.InvariantCulture));
            sb.Append('}');
            return Encoding.UTF8.GetBytes(sb.ToString());
        }

        public static ShimTaskResultResponse DecodeTaskResult(byte[] utf8Bytes)
        {
            var response = new ShimTaskResultResponse();
            if (utf8Bytes == null || utf8Bytes.Length == 0)
            {
                return response;
            }
            if (utf8Bytes.Length > ProxyBatchCodec.MaxFramePayloadBytes)
            {
                throw new InvalidDataException($"JSON control frame ({utf8Bytes.Length} bytes) exceeds maximum ({ProxyBatchCodec.MaxFramePayloadBytes}).");
            }
            var text = Encoding.UTF8.GetString(utf8Bytes);
            var parser = new JsonParser(text);
            if (!(parser.ParseRoot() is Dictionary<string, object?> root))
            {
                return response;
            }
            if (TryGet(root, "result", out var resVal) && resVal != null)
            {
                response.Result = Convert.ToInt32(resVal, CultureInfo.InvariantCulture);
            }
            PopulateModifiedVariables(root, response.ModifiedVariables);
            PopulateEvents(root, response.Events);
            return response;
        }

        public static ShimComponentAckResponse DecodeComponentAck(byte[] utf8Bytes)
        {
            var response = new ShimComponentAckResponse();
            if (utf8Bytes == null || utf8Bytes.Length == 0)
            {
                return response;
            }
            if (utf8Bytes.Length > ProxyBatchCodec.MaxFramePayloadBytes)
            {
                throw new InvalidDataException($"JSON control frame ({utf8Bytes.Length} bytes) exceeds maximum ({ProxyBatchCodec.MaxFramePayloadBytes}).");
            }
            var text = Encoding.UTF8.GetString(utf8Bytes);
            var parser = new JsonParser(text);
            if (!(parser.ParseRoot() is Dictionary<string, object?> root))
            {
                return response;
            }
            PopulateModifiedVariables(root, response.ModifiedVariables);
            PopulateEvents(root, response.Events);
            return response;
        }

        private static void PopulateModifiedVariables(Dictionary<string, object?> root, Dictionary<string, object?> target)
        {
            if (TryGet(root, "modifiedVariables", out var modObj) && modObj is Dictionary<string, object?> modMap)
            {
                foreach (var kv in modMap)
                {
                    target[kv.Key] = kv.Value;
                }
            }
        }

        private static void PopulateEvents(Dictionary<string, object?> root, List<ShimEventRecord> target)
        {
            if (TryGet(root, "events", out var evObj) && evObj is List<object?> list)
            {
                for (var i = 0; i < list.Count; i++)
                {
                    if (!(list[i] is Dictionary<string, object?> item)) continue;
                    var rec = new ShimEventRecord();
                    if (TryGet(item, "severity", out var sev) && sev != null) rec.Severity = sev.ToString() ?? "information";
                    if (TryGet(item, "code", out var code) && code != null) rec.Code = Convert.ToInt32(code, CultureInfo.InvariantCulture);
                    if (TryGet(item, "subComponent", out var sub) && sub != null) rec.SubComponent = sub.ToString() ?? string.Empty;
                    if (TryGet(item, "description", out var desc) && desc != null) rec.Description = desc.ToString() ?? string.Empty;
                    target.Add(rec);
                }
            }
        }

        private static bool TryGet(Dictionary<string, object?> map, string key, out object? value)
            => map.TryGetValue(key, out value);

        private static void WriteColumns(StringBuilder sb, IReadOnlyList<ShimColumnSchema>? cols)
        {
            sb.Append('[');
            if (cols != null)
            {
                for (var i = 0; i < cols.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    var c = cols[i];
                    sb.Append("{\"index\":");
                    sb.Append(c.Index.ToString(CultureInfo.InvariantCulture));
                    sb.Append(",\"name\":");
                    WriteString(sb, c.Name);
                    sb.Append(",\"lineageId\":");
                    sb.Append(c.LineageId.ToString(CultureInfo.InvariantCulture));
                    sb.Append(",\"dataType\":");
                    sb.Append(((ushort)c.DataType).ToString(CultureInfo.InvariantCulture));
                    sb.Append(",\"length\":");
                    sb.Append(c.Length.ToString(CultureInfo.InvariantCulture));
                    sb.Append(",\"precision\":");
                    sb.Append(c.Precision.ToString(CultureInfo.InvariantCulture));
                    sb.Append(",\"scale\":");
                    sb.Append(c.Scale.ToString(CultureInfo.InvariantCulture));
                    sb.Append(",\"codePage\":");
                    sb.Append(c.CodePage.ToString(CultureInfo.InvariantCulture));
                    sb.Append(",\"isReadOnly\":");
                    sb.Append(c.IsReadOnly ? "true" : "false");
                    sb.Append('}');
                }
            }
            sb.Append(']');
        }

        private static void WriteVariableMap(StringBuilder sb, IReadOnlyDictionary<string, object?>? variables)
        {
            sb.Append('{');
            if (variables != null)
            {
                var first = true;
                foreach (var kv in variables)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    WriteString(sb, kv.Key);
                    sb.Append(':');
                    WriteScalar(sb, kv.Value);
                }
            }
            sb.Append('}');
        }

        private static void WriteStringArray(StringBuilder sb, IReadOnlyList<string>? items)
        {
            sb.Append('[');
            if (items != null)
            {
                for (var i = 0; i < items.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    WriteString(sb, items[i]);
                }
            }
            sb.Append(']');
        }

        private static void WriteConnections(StringBuilder sb, IReadOnlyList<ShimConnectionDescriptor>? conns)
        {
            sb.Append('[');
            if (conns != null)
            {
                for (var i = 0; i < conns.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    var c = conns[i];
                    sb.Append("{\"name\":");
                    WriteString(sb, c.Name);
                    sb.Append(",\"connectionString\":");
                    WriteString(sb, c.ConnectionString);
                    sb.Append(",\"creationName\":");
                    WriteString(sb, c.CreationName);
                    sb.Append('}');
                }
            }
            sb.Append(']');
        }

        private static void WriteScalar(StringBuilder sb, object? value)
        {
            if (value == null || value is DBNull)
            {
                sb.Append("null");
                return;
            }
            switch (value)
            {
                case bool b:
                    sb.Append(b ? "true" : "false");
                    break;
                case sbyte or byte or short or ushort or int or uint or long or ulong:
                    sb.Append(Convert.ToString(value, CultureInfo.InvariantCulture));
                    break;
                case float f:
                    if (float.IsNaN(f) || float.IsInfinity(f)) sb.Append("null");
                    else sb.Append(f.ToString("R", CultureInfo.InvariantCulture));
                    break;
                case double d:
                    if (double.IsNaN(d) || double.IsInfinity(d)) sb.Append("null");
                    else sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
                    break;
                case decimal m:
                    sb.Append(m.ToString(CultureInfo.InvariantCulture));
                    break;
                case DateTime dt:
                    WriteString(sb, dt.ToString("O", CultureInfo.InvariantCulture));
                    break;
                case DateTimeOffset dto:
                    WriteString(sb, dto.ToString("O", CultureInfo.InvariantCulture));
                    break;
                default:
                    WriteString(sb, value.ToString() ?? string.Empty);
                    break;
            }
        }

        private static void WriteString(StringBuilder sb, string value)
        {
            sb.Append('"');
            for (var i = 0; i < value.Length; i++)
            {
                var ch = value[i];
                switch (ch)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (ch < 0x20)
                        {
                            sb.Append("\\u");
                            sb.Append(((int)ch).ToString("x4", CultureInfo.InvariantCulture));
                        }
                        else
                        {
                            sb.Append(ch);
                        }
                        break;
                }
            }
            sb.Append('"');
        }

        private sealed class JsonParser
        {
            private readonly string _text;
            private int _pos;

            public JsonParser(string text)
            {
                _text = text;
            }

            public object? ParseRoot()
            {
                var value = ParseValue(0);
                SkipWs();
                if (_pos < _text.Length)
                {
                    throw new FormatException($"Unexpected trailing JSON token '{_text[_pos]}' at position {_pos}.");
                }
                return value;
            }

            public object? ParseValue(int depth)
            {
                if (depth > MaxParseDepth) throw new InvalidOperationException("JSON nesting exceeds maximum depth.");
                SkipWs();
                if (_pos >= _text.Length) return null;
                var ch = _text[_pos];
                if (ch == '{') return ParseObject(depth + 1);
                if (ch == '[') return ParseArray(depth + 1);
                if (ch == '"') return ParseString();
                if (ch == 't' && Match("true")) return true;
                if (ch == 'f' && Match("false")) return false;
                if (ch == 'n' && Match("null")) return null;
                if (ch == '-' || (ch >= '0' && ch <= '9')) return ParseNumber();
                throw new FormatException($"Unexpected JSON token '{ch}' at position {_pos}.");
            }

            private Dictionary<string, object?> ParseObject(int depth)
            {
                _pos++; // '{'
                var dict = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
                SkipWs();
                if (_pos < _text.Length && _text[_pos] == '}')
                {
                    _pos++;
                    return dict;
                }
                var itemCount = 0;
                while (_pos < _text.Length)
                {
                    if (++itemCount > MaxCollectionItems)
                    {
                        throw new InvalidDataException($"JSON object exceeds maximum of {MaxCollectionItems} properties.");
                    }
                    SkipWs();
                    var key = ParseString();
                    SkipWs();
                    if (_pos >= _text.Length || _text[_pos] != ':') throw new FormatException("Expected ':' in JSON object.");
                    _pos++;
                    var val = ParseValue(depth);
                    dict[key] = val;
                    SkipWs();
                    if (_pos < _text.Length && _text[_pos] == ',')
                    {
                        _pos++;
                        continue;
                    }
                    if (_pos < _text.Length && _text[_pos] == '}')
                    {
                        _pos++;
                        return dict;
                    }
                    throw new FormatException("Expected ',' or '}' in JSON object.");
                }
                throw new FormatException("Unterminated JSON object.");
            }

            private List<object?> ParseArray(int depth)
            {
                _pos++; // '['
                var list = new List<object?>();
                SkipWs();
                if (_pos < _text.Length && _text[_pos] == ']')
                {
                    _pos++;
                    return list;
                }
                while (_pos < _text.Length)
                {
                    if (list.Count >= MaxCollectionItems)
                    {
                        throw new InvalidDataException($"JSON array exceeds maximum of {MaxCollectionItems} elements.");
                    }
                    list.Add(ParseValue(depth));
                    SkipWs();
                    if (_pos < _text.Length && _text[_pos] == ',')
                    {
                        _pos++;
                        continue;
                    }
                    if (_pos < _text.Length && _text[_pos] == ']')
                    {
                        _pos++;
                        return list;
                    }
                    throw new FormatException("Expected ',' or ']' in JSON array.");
                }
                throw new FormatException("Unterminated JSON array.");
            }

            private string ParseString()
            {
                if (_pos >= _text.Length || _text[_pos] != '"') throw new FormatException("Expected '\"'.");
                _pos++;
                var sb = new StringBuilder();
                while (_pos < _text.Length)
                {
                    var ch = _text[_pos++];
                    if (ch == '"') return sb.ToString();
                    if (ch != '\\')
                    {
                        sb.Append(ch);
                        continue;
                    }
                    if (_pos >= _text.Length) throw new FormatException("Unterminated escape sequence.");
                    var esc = _text[_pos++];
                    switch (esc)
                    {
                        case '"': sb.Append('"'); break;
                        case '\\': sb.Append('\\'); break;
                        case '/': sb.Append('/'); break;
                        case 'b': sb.Append('\b'); break;
                        case 'f': sb.Append('\f'); break;
                        case 'n': sb.Append('\n'); break;
                        case 'r': sb.Append('\r'); break;
                        case 't': sb.Append('\t'); break;
                        case 'u':
                            if (_pos + 4 > _text.Length) throw new FormatException("Truncated \\u escape.");
                            var code = ParseHex4(_text, _pos);
                            _pos += 4;
                            sb.Append((char)code);
                            break;
                        default:
                            throw new FormatException($"Invalid escape '\\{esc}'.");
                    }
                }
                throw new FormatException("Unterminated JSON string.");
            }

            private object ParseNumber()
            {
                var start = _pos;
                if (_text[_pos] == '-') _pos++;
                while (_pos < _text.Length && _text[_pos] >= '0' && _text[_pos] <= '9') _pos++;
                var isFloat = false;
                if (_pos < _text.Length && _text[_pos] == '.')
                {
                    isFloat = true;
                    _pos++;
                    while (_pos < _text.Length && _text[_pos] >= '0' && _text[_pos] <= '9') _pos++;
                }
                if (_pos < _text.Length && (_text[_pos] == 'e' || _text[_pos] == 'E'))
                {
                    isFloat = true;
                    _pos++;
                    if (_pos < _text.Length && (_text[_pos] == '+' || _text[_pos] == '-')) _pos++;
                    while (_pos < _text.Length && _text[_pos] >= '0' && _text[_pos] <= '9') _pos++;
                }
                var slice = _text.Substring(start, _pos - start);
                if (!isFloat && long.TryParse(slice, NumberStyles.Integer, CultureInfo.InvariantCulture, out var l))
                {
                    return l;
                }
                return double.Parse(slice, NumberStyles.Float, CultureInfo.InvariantCulture);
            }

            private bool Match(string literal)
            {
                if (_pos + literal.Length > _text.Length) return false;
                for (var i = 0; i < literal.Length; i++)
                {
                    if (_text[_pos + i] != literal[i]) return false;
                }
                _pos += literal.Length;
                return true;
            }

            private static ushort ParseHex4(string text, int start)
            {
                int value = 0;
                for (var i = 0; i < 4; i++)
                {
                    var ch = text[start + i];
                    int nibble;
                    if (ch >= '0' && ch <= '9') nibble = ch - '0';
                    else if (ch >= 'a' && ch <= 'f') nibble = ch - 'a' + 10;
                    else if (ch >= 'A' && ch <= 'F') nibble = ch - 'A' + 10;
                    else throw new FormatException($"Invalid hex digit '{ch}' in \\u escape.");
                    value = (value << 4) | nibble;
                }
                return (ushort)value;
            }

            private void SkipWs()
            {
                while (_pos < _text.Length)
                {
                    var c = _text[_pos];
                    if (c == ' ' || c == '\t' || c == '\r' || c == '\n') _pos++;
                    else break;
                }
            }
        }
    }
}
