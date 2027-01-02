using System.Buffers;
using System.Globalization;
using System.Text;

namespace Varia.Backend.Results;

internal enum TextFormat { Tsv, Csv, Json, SqlIn, SqlInsert, Markdown }

internal enum TsvMode { Flatten, Raw, Quoted }

internal enum SqlDialect { SqlServer, BigQuery }

/// <summary>How text is laid out. Copy: tab-separated (flattened, raw or spreadsheet-quoted), CSV, JSON, SQL IN,
/// SQL INSERT or Markdown table, the platform's end of line between lines and none after the last, NUL as a space on
/// the clipboard. Save: a header row, a BOM for CSV and TSV, CRLF after every line (LF for JSON). docs/ipc.md has the
/// table; tests/fixtures/results-text/cases.json pins the bytes.</summary>
internal sealed record TextOptions(TextFormat Format, bool Headers, bool NullAsEmpty, bool Crlf, bool TrailingEol, bool Bom)
{
    /// <summary>Text for the clipboard, which Windows ends at the first NUL: each becomes a space, or the rest of the copy
    /// would be lost.</summary>
    public bool Clipboard { get; init; }

    /// <summary>How TSV cells handle tabs, line breaks and quotes: Flatten replaces them with spaces, Raw keeps them
    /// verbatim, Quoted wraps fields that hold tabs, quotes or line breaks in RFC-style double quotes for spreadsheets.</summary>
    public TsvMode TsvMode { get; init; }

    public SqlDialect Dialect { get; init; } = SqlDialect.SqlServer;
    public string? TableName { get; init; }
    public bool Distinct { get; init; }

    public static TextOptions Copy(bool headers, bool crlf, string? format = null, string? dialect = null, string? tableName = null, bool distinct = false)
    {
        var parsedDialect = dialect switch
        {
            null or "sqlserver" => SqlDialect.SqlServer,
            "bigquery" => SqlDialect.BigQuery,
            _ => throw new ArgumentOutOfRangeException(nameof(dialect), dialect, "Unknown SQL dialect.")
        };
        return format switch
        {
            null or "tsv" => new(TextFormat.Tsv, headers, false, crlf, false, false) { Clipboard = true, TsvMode = TsvMode.Flatten },
            "raw" => new(TextFormat.Tsv, headers, false, crlf, false, false) { Clipboard = true, TsvMode = TsvMode.Raw },
            "quotedTsv" => new(TextFormat.Tsv, headers, false, crlf, false, false) { Clipboard = true, TsvMode = TsvMode.Quoted },
            "csv" => new(TextFormat.Csv, headers, true, crlf, false, false) { Clipboard = true },
            "json" => new(TextFormat.Json, false, false, false, false, false) { Clipboard = true },
            "sqlIn" => new(TextFormat.SqlIn, false, false, crlf, false, false) { Clipboard = true, Dialect = parsedDialect, Distinct = distinct },
            "sqlInsert" => new(TextFormat.SqlInsert, true, false, crlf, false, false) { Clipboard = true, Dialect = parsedDialect, TableName = tableName },
            "markdown" => new(TextFormat.Markdown, true, false, crlf, false, false) { Clipboard = true },
            _ => throw new ArgumentOutOfRangeException(nameof(format), format, "Unknown copy format.")
        };
    }

    public static bool IsCopyFormat(string? format) => format is null or "tsv" or "raw" or "quotedTsv" or "csv" or "json" or "sqlIn" or "sqlInsert" or "markdown";
    public static bool IsSqlDialect(string? dialect) => dialect is null or "sqlserver" or "bigquery";

    /// <param name="nullText">"empty" or "NULL"; JSON always writes null.</param>
    public static TextOptions Export(TextFormat format, bool headers, string nullText) =>
        new(format, headers && format != TextFormat.Json, nullText == "empty", format != TextFormat.Json, true, format != TextFormat.Json);
}

/// <summary>The only formatter of Copy and Save Results As text. It reads stored pages through <see cref="PageView"/> and
/// writes UTF-8 straight to the output: CSV quoting, TSV replacement and JSON escaping work on bytes, which is safe
/// because every byte that needs attention is ASCII (and U+2028/U+2029, matched as their three bytes). Writes ask the
/// output for at least one byte at a time, so any chunk size works. BigQuery INSERT constructors parse one
/// bounded array or struct cell at a time to recover its members and types.</summary>
internal sealed partial class ResultTextWriter
{
    public const string NoColumnName = "(No column name)";
    /// <summary>Source rows a transposed copy or save writes (they are its fields): those a transposed grid draws, a page's
    /// columns less the one that names the source columns (limits.transpose.maxRows).</summary>
    public const int MaxTransposedRows = PageBuilder.MaxColumns - 1;
    /// <summary>Transposed text's first field, which holds the source columns' names.</summary>
    public const string NameField = "Column";
    /// <summary>The most of a header column's value that names a transposed field, as a transposed grid's header shows it.</summary>
    public const int FieldNameChars = 128;
    private static readonly SearchValues<byte> TsvSpecial = SearchValues.Create("\t\n\r"u8);
    private static readonly SearchValues<byte> ClipboardSpecial = SearchValues.Create("\t\n\r\0"u8);
    private static readonly SearchValues<byte> QuotedTsvSpecial = SearchValues.Create("\t\"\n\r"u8);
    private static readonly SearchValues<byte> CsvSpecial = SearchValues.Create(",\"\n\r"u8);
    private static readonly SearchValues<byte> QuoteOrNul = SearchValues.Create("\"\0"u8);
    private static readonly SearchValues<byte> JsonSpecial = SearchValues.Create([.. Enumerable.Range(0, 0x20).Select(value => (byte)value), (byte)'"', (byte)'\\', 0xE2]);
    private static readonly byte[] Hex = "0123456789ABCDEF"u8.ToArray();
    internal enum ValueKind : byte { Text, Number, Bit, Binary }

    private readonly IBufferWriter<byte> output;
    private readonly TextOptions options;
    private readonly IReadOnlyList<ResultColumn> columns;
    private readonly ValueKind[] kinds;
    private enum SqlStyle { Ordinary, Temporal, LegacyDate, Numeric, BigNumeric }
    private readonly SqlStyle[] sqlStyles;
    private readonly InsertType?[]? insertTypes;
    /// <summary>Each column's pair when it is a previous-value column (role old), else -1.</summary>
    private readonly int[] olds;
    private readonly byte[][]? keys;
    /// <summary>Transposed JSON: the fields' keys (the name field's, then one per source row written).</summary>
    private byte[][]? fieldKeys;
    private long lines;
    /// <summary>JSON objects written, which the separators and the closing bracket follow.</summary>
    private long records;
    private int field;
    private readonly int maxInsertRows;
    private readonly HashSet<string>.AlternateLookup<ReadOnlySpan<char>>? seenInValues;
    private readonly ArrayBufferWriter<byte>? sqlInScratch;
    private char[]? sqlInChars;
    private long sqlInCount;
    private byte[]? insertPrefix;
    private int insertRowsInChunk;
    private bool insertChunkOpen;
    private bool hasInsertOutput;
    private bool markdownHasTable;

    public ResultTextWriter(IBufferWriter<byte> output, TextOptions options, IReadOnlyList<ResultColumn> columns)
    {
        this.output = output;
        this.options = options;
        this.columns = columns;
        kinds = [.. columns.Select(Kind)];
        if (options is { Dialect: SqlDialect.BigQuery, Format: TextFormat.SqlInsert })
            insertTypes = [.. columns.Select(InsertType.ForColumn)];
        sqlStyles = [.. columns.Select(column => column.SortKind switch
        {
            ColumnTypes.DateTime when ColumnTypes.BaseName(column.DataType) is "datetime" or "smalldatetime" => SqlStyle.LegacyDate,
            ColumnTypes.Date or ColumnTypes.Time or ColumnTypes.DateTime or ColumnTypes.Timestamp => SqlStyle.Temporal,
            ColumnTypes.Decimal => ColumnTypes.BaseName(column.DataType) switch
            {
                "numeric" => SqlStyle.Numeric, "bignumeric" => SqlStyle.BigNumeric, _ => SqlStyle.Ordinary
            },
            _ => SqlStyle.Ordinary
        })];
        olds = [.. columns.Select(column => column is { Role: "old", Of: { } of } ? of : -1)];
        if (options.Format == TextFormat.Json) keys = JsonKeys(columns);
        maxInsertRows = options.Dialect == SqlDialect.SqlServer ? 1000 : int.MaxValue;
        if (options.Format == TextFormat.SqlIn && options.Distinct)
        {
            seenInValues = new HashSet<string>(StringComparer.Ordinal).GetAlternateLookup<ReadOnlySpan<char>>();
            sqlInScratch = new ArrayBufferWriter<byte>(256);
        }
    }

    public long Bytes { get; private set; }
    public bool HasFull => output is ChunkedBuffer { HasFull: true };
    public long Rows { get; private set; }
    /// <summary>Transposed text: the source columns written so far, each a line (or a JSON object).</summary>
    public long Columns { get; private set; }
    public long TruncatedCells { get; private set; }
    public long NullsOmitted { get; private set; }
    private ReadOnlySpan<byte> Eol => options.Crlf ? "\r\n"u8 : "\n"u8;

    /// <summary>A column that is not data: a live table's or a diff's row tone (role tone), which the grid shows as the row's
    /// colour, and a diff's hidden suffix (roles old, mark, leftRow, rightRow), which it draws in the row header. Copy, search,
    /// sort, filters and profiles leave them out; only Save of a diff writes the marker and row numbers (ResultJobs). A live
    /// table's identity columns (role hidden) are read by its owner's row actions and never shown. The renderer's
    /// isHiddenColumn tests the same roles.</summary>
    public static bool Hidden(ResultColumn column) => column.Role is "old" or "mark" or "leftRow" or "rightRow" or "tone" or "hidden";

    internal static ValueKind Kind(ResultColumn column)
    {
        if (column.Wire == "binary") return ValueKind.Binary;
        return column.SortKind switch
        {
            ColumnTypes.Boolean => ValueKind.Bit,
            ColumnTypes.Integer or ColumnTypes.Decimal or ColumnTypes.Float => ValueKind.Number,
            _ => ValueKind.Text
        };
    }

    /// <summary>JSON object keys: a blank name becomes Column{ordinal}, and a repeated one gets _2, _3 and so on.</summary>
    private static byte[][] JsonKeys(IReadOnlyList<ResultColumn> columns)
    {
        var used = new HashSet<string>(StringComparer.Ordinal);
        var next = new Dictionary<string, int>(StringComparer.Ordinal);
        var keys = new byte[columns.Count][];
        for (var i = 0; i < columns.Count; i++)
            keys[i] = JsonKey(Unique(used, next, string.IsNullOrEmpty(columns[i].Name) ? "Column" + (i + 1) : columns[i].Name));
        return keys;
    }

    /// <summary><paramref name="name"/>, or with _2, _3 and so on when it is already used. <paramref name="next"/> keeps the
    /// suffix each repeated name goes on from: a header column of few values repeats one thousands of times, and trying
    /// every suffix from _2 each time would be quadratic.</summary>
    private static string Unique(HashSet<string> used, Dictionary<string, int> next, string name)
    {
        if (used.Add(name)) return name;
        var n = next.GetValueOrDefault(name, 2);
        string key;
        do key = name + "_" + n++.ToString(CultureInfo.InvariantCulture);
        while (!used.Add(key));
        next[name] = n;
        return key;
    }

    private static byte[] JsonKey(string key)
    {
        var buffer = new ArrayBufferWriter<byte>();
        new ResultTextWriter(buffer, new TextOptions(TextFormat.Json, false, false, false, false, false), []).JsonString(Encoding.UTF8.GetBytes(key));
        return buffer.WrittenSpan.ToArray();
    }

    /// <summary>The name a source row's field has in transposed text when a header column names the fields: that column's
    /// value for the row as a transposed grid's header shows it. NULL (and a cell that could not be read) is "NULL", an
    /// empty value "(blank)", binary 0x hex, and a longer value its first <see cref="FieldNameChars"/> characters. A line
    /// break, TAB or NUL in it is a space, as tab-separated text writes one, in every format: names made distinct here
    /// then stay distinct once written.</summary>
    public static string FieldName(in PageView page, int row, int column)
    {
        if (page.IsNull(column, row)) return "NULL";
        var span = page.Span(column, row);
        if (page.Wire(column) == WireKind.Binary) return "0x" + Convert.ToHexString(span[..Math.Min(span.Length, (FieldNameChars - 2) / 2)]);
        if (span.IsEmpty) return "(blank)";
        // Only the first characters are kept: decode a prefix that holds more than them (four bytes a character at most),
        // cut at a character boundary, not a value of megabytes.
        var take = Math.Min(span.Length, 4 * (FieldNameChars + 1));
        while (take < span.Length && take > 0 && (span[take] & 0xc0) == 0x80) take--;
        var text = Encoding.UTF8.GetString(span[..take]);
        if (text.AsSpan().ContainsAny('\t', '\n', '\r') || text.Contains('\0')) text = text.Replace("\r\n", " ").Replace('\t', ' ').Replace('\n', ' ').Replace('\r', ' ').Replace('\0', ' ');
        return CellFormat.Prefix(text, FieldNameChars, out _).ToString();
    }

    /// <summary>"Row N", a source row's field when no header column names the fields: N is its place in the view, from 1.</summary>
    public static string RowName(long position) => "Row " + (position + 1).ToString(CultureInfo.InvariantCulture);

    /// <summary>Transposed text's field names after <see cref="NameField"/>, made distinct as JSON keys are: a name already
    /// used (<see cref="NameField"/> included) gets _2, _3 and so on, in every format.</summary>
    public static string[] UniqueFields(IReadOnlyList<string> names)
    {
        var used = new HashSet<string>(StringComparer.Ordinal) { NameField };
        var next = new Dictionary<string, int>(StringComparer.Ordinal);
        var unique = new string[names.Count];
        for (var i = 0; i < unique.Length; i++) unique[i] = Unique(used, next, names[i]);
        return unique;
    }

    /// <summary>The BOM and, for JSON, the opening bracket.</summary>
    public void Begin()
    {
        if (options.Bom) Write("﻿"u8);
        if (options.Format == TextFormat.Json) Write("["u8);
    }

    /// <summary>A header line for the selected columns, when headers are on (never for JSON, whose rows carry their keys).</summary>
    public void Header(ReadOnlySpan<int> selected)
    {
        if (options.Format == TextFormat.SqlIn) return;
        if (options.Format == TextFormat.SqlInsert)
        {
            CloseInsertChunk();
            if (selected.IsEmpty) { insertPrefix = null; return; }
            var sb = new StringBuilder();
            sb.Append("INSERT INTO ");
            sb.Append(FormatSqlTableName(options.TableName, options.Dialect, options.Clipboard));
            sb.Append(" (");
            for (var i = 0; i < selected.Length; i++)
            {
                if (i > 0) sb.Append(", ");
                var colName = columns[selected[i]].Name;
                sb.Append(QuoteSqlIdentifier(string.IsNullOrEmpty(colName) ? $"Column{selected[i] + 1}" : colName, options.Dialect, options.Clipboard));
            }
            sb.Append(')');
            sb.Append(options.Crlf ? "\r\n" : "\n");
            sb.Append("VALUES");
            insertPrefix = Encoding.UTF8.GetBytes(sb.ToString());
            return;
        }
        if (options.Format == TextFormat.Markdown)
        {
            if (selected.IsEmpty) return;
            if (markdownHasTable) { Write(Eol); Write(Eol); }
            markdownHasTable = true;
            Write("| "u8);
            for (var i = 0; i < selected.Length; i++)
            {
                if (i > 0) Write(" | "u8);
                var name = columns[selected[i]].Name;
                WriteMarkdownText(Encoding.UTF8.GetBytes(string.IsNullOrEmpty(name) ? NoColumnName : name));
            }
            Write(" |"u8);
            Write(Eol);
            Write("| "u8);
            for (var i = 0; i < selected.Length; i++)
            {
                if (i > 0) Write(" | "u8);
                Write(kinds[selected[i]] == ValueKind.Number ? "---:"u8 : "---"u8);
            }
            Write(" |"u8);
            lines += 2;
            return;
        }
        if (options.Format == TextFormat.Json || !options.Headers) return;
        BeginLine();
        for (var i = 0; i < selected.Length; i++)
        {
            if (i > 0) Write(options.Format == TextFormat.Csv ? ","u8 : "\t"u8);
            var name = columns[selected[i]].Name;
            var bytes = Encoding.UTF8.GetBytes(string.IsNullOrEmpty(name) ? NoColumnName : name);
            if (options.Format == TextFormat.Csv) CsvField(bytes);
            else TsvHeaderText(bytes);
        }
        EndLine();
    }

    public void Row(in PageView page, int row, ReadOnlySpan<int> selected) => Row(page, row, selected, []);

    /// <summary>A row of a one-row comparison's Save: a previous-value column (role old) is let through, written only where
    /// its pair is <paramref name="changed"/>: elsewhere its field is empty (a JSON object leaves its key out), and a changed
    /// cell whose old value is NULL is written as NULL whatever the NULL text, so "changed from NULL" never reads as
    /// "unchanged".</summary>
    public void Row(in PageView page, int row, ReadOnlySpan<int> selected, ReadOnlySpan<bool> changed)
    {
        if (options.Format == TextFormat.SqlIn)
        {
            for (var i = 0; i < selected.Length; i++) EmitSqlInValue(page, row, selected[i]);
            Rows++;
            return;
        }
        if (options.Format == TextFormat.SqlInsert)
        {
            if (!selected.IsEmpty && insertPrefix is not null)
            {
                BeginInsertRow();
                for (var i = 0; i < selected.Length; i++)
                {
                    if (i > 0) Write(", "u8);
                    Cell(page, row, selected[i]);
                }
                Write(")"u8);
            }
            Rows++;
            return;
        }
        if (options.Format == TextFormat.Markdown)
        {
            if (!selected.IsEmpty)
            {
                Write(Eol);
                Write("| "u8);
                for (var i = 0; i < selected.Length; i++)
                {
                    if (i > 0) Write(" | "u8);
                    Cell(page, row, selected[i]);
                }
                Write(" |"u8);
                lines++;
            }
            Rows++;
            return;
        }
        if (options.Format == TextFormat.Json)
        {
            Write(records == 0 ? "\n{"u8 : ",\n{"u8);
            var written = 0;
            for (var i = 0; i < selected.Length; i++)
            {
                var old = Previous(selected[i], changed);
                if (old == false) continue;
                if (written++ > 0) Write(","u8);
                Write(keys![selected[i]]);
                Write(":"u8);
                Cell(page, row, selected[i]);
            }
            Write("}"u8);
            records++;
        }
        else
        {
            BeginLine();
            for (var i = 0; i < selected.Length; i++)
            {
                if (i > 0) Write(options.Format == TextFormat.Csv ? ","u8 : "\t"u8);
                var old = Previous(selected[i], changed);
                if (old == false) continue;
                if (old == true && page.IsNull(selected[i], row)) Write("NULL"u8);
                else Cell(page, row, selected[i]);
            }
            EndLine();
        }
        Rows++;
    }

    /// <summary>For a previous-value column (role old), whether its pair changed in this row; null for any other column.</summary>
    private bool? Previous(int column, ReadOnlySpan<bool> changed) => olds[column] is >= 0 and var of ? of < changed.Length && changed[of] : null;

    /// <summary>Transposed text (a grid drawn transposed, copied or saved as drawn): each line is a source column and each
    /// field a source row. This names the fields, <paramref name="names"/> being the rows' (<see cref="UniqueFields"/>):
    /// with headers a first line of <see cref="NameField"/> and the names; for JSON they are every object's keys. It is
    /// called once before a block's <see cref="BeginColumn"/> calls, with as many names as each line then has cells.</summary>
    public void TransposedHeader(IReadOnlyList<string> names)
    {
        if (options.Format == TextFormat.SqlIn) return;
        if (options.Format == TextFormat.SqlInsert)
        {
            CloseInsertChunk();
            var sb = new StringBuilder();
            sb.Append("INSERT INTO ");
            sb.Append(FormatSqlTableName(options.TableName, options.Dialect, options.Clipboard));
            sb.Append(" (");
            sb.Append(QuoteSqlIdentifier(NameField, options.Dialect, options.Clipboard));
            foreach (var name in names)
            {
                sb.Append(", ");
                sb.Append(QuoteSqlIdentifier(name, options.Dialect, options.Clipboard));
            }
            sb.Append(')');
            sb.Append(options.Crlf ? "\r\n" : "\n");
            sb.Append("VALUES");
            insertPrefix = Encoding.UTF8.GetBytes(sb.ToString());
            return;
        }
        if (options.Format == TextFormat.Markdown)
        {
            if (markdownHasTable) { Write(Eol); Write(Eol); }
            markdownHasTable = true;
            Write("| "u8);
            WriteMarkdownText(Encoding.UTF8.GetBytes(NameField));
            foreach (var name in names)
            {
                Write(" | "u8);
                WriteMarkdownText(Encoding.UTF8.GetBytes(name));
            }
            Write(" |"u8);
            Write(Eol);
            Write("| ---"u8);
            for (var i = 0; i < names.Count; i++) Write(" | ---"u8);
            Write(" |"u8);
            lines += 2;
            return;
        }
        if (options.Format == TextFormat.Json)
        {
            fieldKeys = new byte[names.Count + 1][];
            fieldKeys[0] = JsonKey(NameField);
            for (var i = 0; i < names.Count; i++) fieldKeys[i + 1] = JsonKey(names[i]);
            return;
        }
        if (!options.Headers) return;
        BeginLine();
        Text(Encoding.UTF8.GetBytes(NameField));
        foreach (var name in names)
        {
            Separator();
            Text(Encoding.UTF8.GetBytes(name));
        }
        EndLine();
    }

    /// <summary>Starts a source column's line (or JSON object): with headers, and always for JSON, its name comes first.</summary>
    public void BeginColumn(int column)
    {
        field = 0;
        if (options.Format == TextFormat.SqlIn) return;
        var name = Encoding.UTF8.GetBytes(string.IsNullOrEmpty(columns[column].Name) ? NoColumnName : columns[column].Name);
        if (options.Format == TextFormat.SqlInsert)
        {
            BeginInsertRow();
            WriteSqlValue(output, name, ValueKind.Text, SqlStyle.Ordinary);
            return;
        }
        if (options.Format == TextFormat.Markdown)
        {
            Write(Eol);
            Write("| "u8);
            WriteMarkdownText(name);
            return;
        }
        if (options.Format == TextFormat.Json)
        {
            Write(records == 0 ? "\n{"u8 : ",\n{"u8);
            Write(fieldKeys![0]);
            Write(":"u8);
            JsonString(name);
            return;
        }
        BeginLine();
        if (options.Headers) Text(name);
    }

    /// <summary>The line's next field: the column's value for one source row. JSON writes every value as text (a field
    /// holds a value of every column, so it has no one type), and NULL as null.</summary>
    public void ColumnCell(in PageView page, int row, int column)
    {
        if (options.Format == TextFormat.SqlIn)
        {
            EmitSqlInValue(page, row, column);
            field++;
            return;
        }
        if (options.Format == TextFormat.SqlInsert)
        {
            Write(", "u8);
            field++;
            Cell(page, row, column);
            return;
        }
        if (options.Format == TextFormat.Markdown)
        {
            Write(" | "u8);
            field++;
            Cell(page, row, column, typed: false);
            return;
        }
        if (options.Format == TextFormat.Json)
        {
            Write(","u8);
            Write(fieldKeys![field + 1]);
            Write(":"u8);
        }
        else if (field > 0 || options.Headers) Separator();
        field++;
        Cell(page, row, column, typed: false);
    }

    public void EndColumn()
    {
        if (options.Format == TextFormat.SqlIn) { Columns++; return; }
        if (options.Format == TextFormat.SqlInsert) { Write(")"u8); Columns++; return; }
        if (options.Format == TextFormat.Markdown) { Write(" |"u8); lines++; Columns++; return; }
        if (options.Format == TextFormat.Json)
        {
            Write("}"u8);
            records++;
        }
        else EndLine();
        Columns++;
    }

    /// <summary>JSON's closing bracket; an empty result is "[]".</summary>
    public void End()
    {
        if (options.Format == TextFormat.Json) Write(records == 0 ? "]\n"u8 : "\n]\n"u8);
        else if (options.Format == TextFormat.SqlIn && sqlInCount > 0) Write(")"u8);
        else if (options.Format == TextFormat.SqlInsert) CloseInsertChunk();
    }

    private void Separator() => Write(options.Format == TextFormat.Csv ? ","u8 : "\t"u8);

    /// <summary>A name as a CSV or TSV field.</summary>
    private void Text(ReadOnlySpan<byte> text)
    {
        if (options.Format == TextFormat.Csv) CsvField(text);
        else TsvHeaderText(text);
    }

    private void BeginLine()
    {
        if (!options.TrailingEol && lines > 0) Write(Eol);
    }

    private void EndLine()
    {
        if (options.TrailingEol) Write(Eol);
        lines++;
    }

    private void CloseInsertChunk()
    {
        if (!insertChunkOpen) return;
        Write(";"u8);
        insertChunkOpen = false;
        insertRowsInChunk = 0;
    }

    private void BeginInsertRow()
    {
        if (insertRowsInChunk >= maxInsertRows) CloseInsertChunk();
        if (!insertChunkOpen)
        {
            if (hasInsertOutput) Write(Eol);
            Write(insertPrefix!);
            Write(Eol);
            insertChunkOpen = true;
            hasInsertOutput = true;
            insertRowsInChunk = 0;
        }
        else
        {
            Write(","u8);
            Write(Eol);
        }
        insertRowsInChunk++;
        lines++;
        Write("("u8);
    }

    // Float pages can have identical display text for distinct values. Keep machine-readable literals round-trippable.
    private bool WriteExactNumber(IBufferWriter<byte> destination, in PageView page, int row, int column)
    {
        if (!page.TryExact(column, row, out var exact) || !double.IsFinite(exact)) return false;
        Span<byte> formatted = stackalloc byte[32];
        var ok = columns[column].DataType.Equals("real", StringComparison.OrdinalIgnoreCase) && (float)exact == exact
            ? System.Buffers.Text.Utf8Formatter.TryFormat((float)exact, formatted, out var written)
            : System.Buffers.Text.Utf8Formatter.TryFormat(exact, formatted, out written);
        if (!ok || !IsJsonNumber(formatted[..written])) return false;
        WriteTo(destination, formatted[..written]);
        return true;
    }

    private void WriteSqlCell(IBufferWriter<byte> destination, in PageView page, int row, int column)
    {
        if (kinds[column] == ValueKind.Number && WriteExactNumber(destination, page, row, column)) return;
        WriteSqlValue(destination, page.Span(column, row), kinds[column], sqlStyles[column]);
    }

    // Probe with reusable scratch, keeping the original ordinal UTF-16 keys. A UTF-8 copy of
    // every unique literal can retain considerably more memory for e.g. Chinese text.
    private bool AddLiteral(HashSet<string>.AlternateLookup<ReadOnlySpan<char>> seen, ReadOnlySpan<byte> literal)
    {
        // Avoid retaining a second cell-sized buffer for very large literals.
        if (literal.Length > 32 * 1024) return seen.Set.Add(Encoding.UTF8.GetString(literal));
        if (sqlInChars is null || sqlInChars.Length < literal.Length)
            sqlInChars = new char[Math.Max(256, (int)System.Numerics.BitOperations.RoundUpToPowerOf2((uint)literal.Length))];
        var length = Encoding.UTF8.GetChars(literal, sqlInChars);
        return seen.Add(sqlInChars.AsSpan(0, length));
    }

    private void EmitSqlInValue(in PageView page, int row, int column)
    {
        if (page.IsNull(column, row)) { NullsOmitted++; return; }
        if (page.IsTruncated(column, row)) TruncatedCells++;
        if (seenInValues is { } seen && sqlInScratch is not null)
        {
            sqlInScratch.Clear();
            WriteSqlCell(sqlInScratch, page, row, column);
            if (!AddLiteral(seen, sqlInScratch.WrittenSpan)) return;
            Write(sqlInCount == 0 ? "IN ("u8 : ", "u8);
            Write(sqlInScratch.WrittenSpan);
        }
        else
        {
            Write(sqlInCount == 0 ? "IN ("u8 : ", "u8);
            WriteSqlCell(output, page, row, column);
        }
        sqlInCount++;
    }

    /// <param name="typed">JSON writes a number or a bit as one (a table's rows); otherwise as text.</param>
    private void Cell(in PageView page, int row, int column, bool typed = true)
    {
        // A cell that could not be read is stored as NULL with an error flag, and written as NULL.
        if (page.IsNull(column, row))
        {
            if (options.Format == TextFormat.Json) Write("null"u8);
            else if (!options.NullAsEmpty) Write("NULL"u8);
            return;
        }
        if (page.IsTruncated(column, row)) TruncatedCells++;
        if (options.Format == TextFormat.SqlInsert)
        {
            if (insertTypes?[column] is { } type) WriteBigQueryInsert(type, page.Span(column, row), column, page.IsTruncated(column, row));
            else WriteSqlCell(output, page, row, column);
            return;
        }
        var value = page.Span(column, row);
        if (options.Format == TextFormat.Markdown)
        {
            if (kinds[column] == ValueKind.Binary)
            {
                Write("0x"u8);
                HexBytes(value);
            }
            else
            {
                WriteMarkdownText(value);
            }
            return;
        }
        switch (kinds[column])
        {
            case ValueKind.Binary:
                if (options.Format == TextFormat.Json) Write("\""u8);
                Write("0x"u8);
                HexBytes(value);
                if (options.Format == TextFormat.Json) Write("\""u8);
                return;
            case ValueKind.Number when typed && options.Format == TextFormat.Json:
                if (WriteExactNumber(output, page, row, column)) return;
                if (IsJsonNumber(value) && KeepsValue(value))
                {
                    Write(value);
                    return;
                }
                break;
            case ValueKind.Bit when typed && options.Format == TextFormat.Json:
                var bit = ColumnTypes.BooleanNumber(value);
                if (bit.Length == 1 && bit[0] is (byte)'0' or (byte)'1')
                {
                    Write(bit[0] == '1' ? "true"u8 : "false"u8);
                    return;
                }
                break;
        }
        switch (options.Format)
        {
            case TextFormat.Tsv: TsvText(value); break;
            case TextFormat.Csv: CsvField(value); break;
            default: JsonString(value); break;
        }
    }

    /// <summary>Header names stay on one line in flattened and raw TSV, and quote as cells do in quoted TSV.</summary>
    private void TsvHeaderText(ReadOnlySpan<byte> text)
    {
        if (options.TsvMode == TsvMode.Quoted) QuotedTsvField(text);
        else FlattenedTsvText(text);
    }

    /// <summary>Writes a TSV cell according to <see cref="TextOptions.TsvMode"/>.</summary>
    private void TsvText(ReadOnlySpan<byte> text)
    {
        switch (options.TsvMode)
        {
            case TsvMode.Raw: WriteClipboardSafe(text); break;
            case TsvMode.Quoted: QuotedTsvField(text); break;
            default: FlattenedTsvText(text); break;
        }
    }

    /// <summary>CRLF, CR, LF and TAB (and NUL on the clipboard) each become one space, so a value stays on its line and in
    /// its column.</summary>
    private void FlattenedTsvText(ReadOnlySpan<byte> text)
    {
        var special = options.Clipboard ? ClipboardSpecial : TsvSpecial;
        while (!text.IsEmpty)
        {
            var at = text.IndexOfAny(special);
            if (at < 0) { Write(text); return; }
            Write(text[..at]);
            Write(" "u8);
            if (text[at] == '\r' && at + 1 < text.Length && text[at + 1] == '\n') at++;
            text = text[(at + 1)..];
        }
    }

    /// <summary>Writes text verbatim, replacing NUL with a space on the clipboard so Windows never truncates at NUL.</summary>
    private void WriteClipboardSafe(ReadOnlySpan<byte> text)
    {
        if (!options.Clipboard) { Write(text); return; }
        while (!text.IsEmpty)
        {
            var at = text.IndexOf((byte)0);
            if (at < 0) { Write(text); return; }
            Write(text[..at]);
            Write(" "u8);
            text = text[(at + 1)..];
        }
    }

    /// <summary>Spreadsheet-safe TSV: quoted only when it holds a tab, quote, CR or LF; quotes are doubled and line breaks
    /// kept so Excel and Google Sheets keep multiline values inside one cell.</summary>
    private void QuotedTsvField(ReadOnlySpan<byte> text)
    {
        if (text.IndexOfAny(QuotedTsvSpecial) < 0) { WriteClipboardSafe(text); return; }
        WriteQuoted(text);
    }

    /// <summary>RFC 4180: quoted only when it holds a comma, quote, CR or LF, or is empty (so '' differs from NULL);
    /// quotes are doubled and line breaks kept.</summary>
    private void CsvField(ReadOnlySpan<byte> text)
    {
        if (!text.IsEmpty && text.IndexOfAny(CsvSpecial) < 0) { WriteClipboardSafe(text); return; }
        WriteQuoted(text);
    }

    private void WriteQuoted(ReadOnlySpan<byte> text)
    {
        Write("\""u8);
        while (!text.IsEmpty)
        {
            var at = options.Clipboard ? text.IndexOfAny(QuoteOrNul) : text.IndexOf((byte)'"');
            if (at < 0) { Write(text); break; }
            if (text[at] == 0)
            {
                Write(text[..at]);
                Write(" "u8);
            }
            else
            {
                Write(text[..(at + 1)]);
                Write("\""u8);
            }
            text = text[(at + 1)..];
        }
        Write("\""u8);
    }

    /// <summary>A JSON string: quote, backslash, C0 controls, U+2028 and U+2029 escaped; everything else raw UTF-8.</summary>
    private void JsonString(ReadOnlySpan<byte> text)
    {
        Write("\""u8);
        Span<byte> escape = stackalloc byte[6];
        while (!text.IsEmpty)
        {
            var at = text.IndexOfAny(JsonSpecial);
            if (at < 0) { Write(text); break; }
            Write(text[..at]);
            var value = text[at];
            if (value == 0xE2)
            {
                if (at + 2 < text.Length && text[at + 1] == 0x80 && text[at + 2] is 0xA8 or 0xA9)
                {
                    Write(text[at + 2] == 0xA8 ? "\\u2028"u8 : "\\u2029"u8);
                    text = text[(at + 3)..];
                }
                else
                {
                    Write(text.Slice(at, 1));
                    text = text[(at + 1)..];
                }
                continue;
            }
            switch (value)
            {
                case (byte)'"': Write("\\\""u8); break;
                case (byte)'\\': Write("\\\\"u8); break;
                case (byte)'\n': Write("\\n"u8); break;
                case (byte)'\r': Write("\\r"u8); break;
                case (byte)'\t': Write("\\t"u8); break;
                case (byte)'\b': Write("\\b"u8); break;
                case (byte)'\f': Write("\\f"u8); break;
                default:
                    "\\u00"u8.CopyTo(escape);
                    escape[4] = Hex[value >> 4];
                    escape[5] = Hex[value & 15];
                    Write(escape);
                    break;
            }
            text = text[(at + 1)..];
        }
        Write("\""u8);
    }

    /// <summary>The JSON number grammar: -?(0|[1-9][0-9]*)(.[0-9]+)?([eE][+-]?[0-9]+)?</summary>
    public static bool IsJsonNumber(ReadOnlySpan<byte> text)
    {
        var i = 0;
        if (i < text.Length && text[i] == '-') i++;
        if (i >= text.Length) return false;
        if (text[i] == '0') i++;
        else if (text[i] is >= (byte)'1' and <= (byte)'9') while (i < text.Length && char.IsAsciiDigit((char)text[i])) i++;
        else return false;
        if (i < text.Length && text[i] == '.')
        {
            var start = ++i;
            while (i < text.Length && char.IsAsciiDigit((char)text[i])) i++;
            if (i == start) return false;
        }
        if (i < text.Length && text[i] is (byte)'e' or (byte)'E')
        {
            i++;
            if (i < text.Length && text[i] is (byte)'+' or (byte)'-') i++;
            var start = i;
            while (i < text.Length && char.IsAsciiDigit((char)text[i])) i++;
            if (i == start) return false;
        }
        return i == text.Length;
    }

    /// <summary>Whether a JSON number keeps its digits through a double, which is how most JSON readers parse one (JavaScript's
    /// JSON.parse, a fraction in Python, spreadsheets): one of 15 significant digits or fewer reads back as the same digits
    /// (DBL_DIG). A bigint, decimal, numeric or money value with more is written as a string instead, whose digits no reader
    /// can change.</summary>
    public static bool KeepsValue(ReadOnlySpan<byte> number)
    {
        int digits = 0, first = -1, last = -1;
        foreach (var b in number)
        {
            if (b is (byte)'e' or (byte)'E') break;
            if (!char.IsAsciiDigit((char)b)) continue;
            if (b != '0')
            {
                if (first < 0) first = digits;
                last = digits;
            }
            digits++;
        }
        return (first < 0 || last - first < 15)
            && System.Buffers.Text.Utf8Parser.TryParse(number, out double parsed, out var consumed)
            && consumed == number.Length && double.IsFinite(parsed);
    }

    private void HexBytes(ReadOnlySpan<byte> bytes) => HexBytes(output, bytes);

    private void HexBytes(IBufferWriter<byte> dest, ReadOnlySpan<byte> bytes)
    {
        Span<byte> pair = stackalloc byte[2];
        var track = ReferenceEquals(dest, output);
        while (!bytes.IsEmpty)
        {
            var span = dest.GetSpan(1);
            var count = Math.Min(bytes.Length, span.Length / 2);
            if (count == 0)
            {
                pair[0] = Hex[bytes[0] >> 4];
                pair[1] = Hex[bytes[0] & 15];
                WriteTo(dest, pair);
                bytes = bytes[1..];
                continue;
            }
            Convert.TryToHexString(bytes[..count], span, out _);
            dest.Advance(2 * count);
            if (track) Bytes += 2 * count;
            bytes = bytes[count..];
        }
    }

    private void Write(ReadOnlySpan<byte> bytes) => WriteTo(output, bytes);

    private void WriteTo(IBufferWriter<byte> dest, ReadOnlySpan<byte> bytes)
    {
        var track = ReferenceEquals(dest, output);
        while (!bytes.IsEmpty)
        {
            var span = dest.GetSpan(1);
            var count = Math.Min(span.Length, bytes.Length);
            bytes[..count].CopyTo(span);
            dest.Advance(count);
            if (track) Bytes += count;
            bytes = bytes[count..];
        }
    }

    private void WriteSqlValue(IBufferWriter<byte> dest, ReadOnlySpan<byte> value, ValueKind kind, SqlStyle style)
    {
        if (kind == ValueKind.Binary)
        {
            if (options.Dialect == SqlDialect.BigQuery)
            {
                WriteTo(dest, "FROM_HEX('"u8);
                HexBytes(dest, value);
                WriteTo(dest, "')"u8);
            }
            else
            {
                WriteTo(dest, "0x"u8);
                HexBytes(dest, value);
            }
            return;
        }
        if (kind == ValueKind.Bit && TryParseSqlBool(value, out var boolVal))
        {
            WriteTo(dest, options.Dialect == SqlDialect.BigQuery ? (boolVal ? "TRUE"u8 : "FALSE"u8) : (boolVal ? "1"u8 : "0"u8));
            return;
        }
        if (kind == ValueKind.Number)
        {
            var trimmed = TrimAsciiSpaces(value);
            if (!trimmed.IsEmpty && trimmed.Length <= 128)
            {
                if (System.Text.Ascii.EqualsIgnoreCase(trimmed, "NaN"u8))
                {
                    WriteTo(dest, options.Dialect == SqlDialect.BigQuery ? "CAST('NaN' AS FLOAT64)"u8 : "CAST(NULL AS float)"u8);
                    return;
                }
                if (System.Text.Ascii.EqualsIgnoreCase(trimmed, "Infinity"u8) || System.Text.Ascii.EqualsIgnoreCase(trimmed, "+Infinity"u8)
                    || System.Text.Ascii.EqualsIgnoreCase(trimmed, "Inf"u8) || System.Text.Ascii.EqualsIgnoreCase(trimmed, "+Inf"u8))
                {
                    WriteTo(dest, options.Dialect == SqlDialect.BigQuery ? "CAST('Infinity' AS FLOAT64)"u8 : "CAST(NULL AS float)"u8);
                    return;
                }
                if (System.Text.Ascii.EqualsIgnoreCase(trimmed, "-Infinity"u8) || System.Text.Ascii.EqualsIgnoreCase(trimmed, "-Inf"u8))
                {
                    WriteTo(dest, options.Dialect == SqlDialect.BigQuery ? "CAST('-Infinity' AS FLOAT64)"u8 : "CAST(NULL AS float)"u8);
                    return;
                }
                if (IsSqlNumber(trimmed))
                {
                    if (options.Dialect == SqlDialect.BigQuery && style is SqlStyle.Numeric or SqlStyle.BigNumeric
                        && trimmed.Length >= 19 && trimmed.IndexOfAny((byte)'.', (byte)'E', (byte)'e') < 0
                        && !long.TryParse(trimmed, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out _))
                    {
                        WriteTo(dest, style == SqlStyle.Numeric ? "NUMERIC '"u8 : "BIGNUMERIC '"u8);
                        WriteTo(dest, trimmed);
                        WriteTo(dest, "'"u8);
                        return;
                    }
                    WriteTo(dest, trimmed);
                    return;
                }
            }
        }
        if (options.Dialect == SqlDialect.BigQuery) WriteBigQueryString(dest, value);
        else WriteSqlServerString(dest, value, style);
    }

    private void WriteSqlServerString(IBufferWriter<byte> dest, ReadOnlySpan<byte> text, SqlStyle style)
    {
        WriteTo(dest, style is SqlStyle.Temporal or SqlStyle.LegacyDate ? "'"u8 : "N'"u8);
        var start = 0;
        for (var i = 0; i < text.Length; i++)
        {
            var b = text[i];
            if (i == 10 && b == ' ' && style == SqlStyle.LegacyDate)
            {
                // The ISO separator keeps datetime and smalldatetime independent of SET DATEFORMAT.
                WriteTo(dest, text[start..i]);
                WriteTo(dest, "T"u8);
                start = i + 1;
            }
            else if (b == '\'')
            {
                WriteTo(dest, text[start..i]);
                WriteTo(dest, "''"u8);
                start = i + 1;
            }
            else if (options.Clipboard && b == 0)
            {
                WriteTo(dest, text[start..i]);
                WriteTo(dest, " "u8);
                start = i + 1;
            }
        }
        WriteTo(dest, text[start..]);
        WriteTo(dest, "'"u8);
    }

    private void WriteBigQueryString(IBufferWriter<byte> dest, ReadOnlySpan<byte> text)
    {
        WriteTo(dest, "'"u8);
        var start = 0;
        for (var i = 0; i < text.Length; i++)
        {
            ReadOnlySpan<byte> escaped = text[i] switch
            {
                (byte)'\\' => "\\\\"u8,
                (byte)'\'' => "\\'"u8,
                (byte)'\n' => "\\n"u8,
                (byte)'\r' => "\\r"u8,
                (byte)'\t' => "\\t"u8,
                0 when options.Clipboard => "\\x00"u8,
                _ => default
            };
            if (escaped.IsEmpty) continue;
            WriteTo(dest, text[start..i]);
            WriteTo(dest, escaped);
            start = i + 1;
        }
        WriteTo(dest, text[start..]);
        WriteTo(dest, "'"u8);
    }

    private static bool TryParseSqlBool(ReadOnlySpan<byte> text, out bool value)
    {
        if (text.Length == 1)
        {
            if (text[0] == '1') { value = true; return true; }
            if (text[0] == '0') { value = false; return true; }
        }
        else if (System.Text.Ascii.EqualsIgnoreCase(text, "true"u8)) { value = true; return true; }
        else if (System.Text.Ascii.EqualsIgnoreCase(text, "false"u8)) { value = false; return true; }
        value = false;
        return false;
    }

    private static ReadOnlySpan<byte> TrimAsciiSpaces(ReadOnlySpan<byte> text)
    {
        var start = 0;
        var end = text.Length;
        while (start < end && text[start] is (byte)' ' or (byte)'\t') start++;
        while (end > start && text[end - 1] is (byte)' ' or (byte)'\t') end--;
        return text[start..end];
    }

    private static bool IsSqlNumber(ReadOnlySpan<byte> text)
    {
        if (text.IsEmpty) return false;
        var i = 0;
        if (text[i] == '-') i++;
        var digitsBefore = 0;
        while (i < text.Length && text[i] is >= (byte)'0' and <= (byte)'9') { digitsBefore++; i++; }
        var digitsAfter = 0;
        if (i < text.Length && text[i] == '.')
        {
            i++;
            while (i < text.Length && text[i] is >= (byte)'0' and <= (byte)'9') { digitsAfter++; i++; }
        }
        if (digitsBefore == 0 && digitsAfter == 0) return false;
        if (i < text.Length && text[i] is (byte)'e' or (byte)'E')
        {
            i++;
            if (i < text.Length && text[i] is (byte)'+' or (byte)'-') i++;
            var expDigits = 0;
            while (i < text.Length && text[i] is >= (byte)'0' and <= (byte)'9') { expDigits++; i++; }
            if (expDigits == 0) return false;
        }
        return i == text.Length;
    }

    private static string SanitizeClipboardString(string text, bool clipboard) => clipboard ? text.Replace('\0', ' ') : text;

    private static string QuoteSqlIdentifier(string name, SqlDialect dialect, bool clipboard)
    {
        var clean = SanitizeClipboardString(name, clipboard);
        return dialect == SqlDialect.BigQuery
            ? "`" + clean.Replace("\\", "\\\\").Replace("`", "\\`") + "`"
            : "[" + clean.Replace("]", "]]") + "]";
    }

    private static string FormatSqlTableName(string? rawTableName, SqlDialect dialect, bool clipboard)
    {
        var trimmed = SanitizeClipboardString((rawTableName ?? string.Empty).Trim(), clipboard);
        if (trimmed.Length == 0) return dialect == SqlDialect.BigQuery ? "`dataset.table_name`" : "[dbo].[TableName]";
        if (dialect == SqlDialect.BigQuery)
        {
            var target = trimmed;
            if (trimmed.StartsWith('`') && trimmed.EndsWith('`') && trimmed.Length >= 2)
            {
                var inner = trimmed.AsSpan(1, trimmed.Length - 2);
                var sb = new StringBuilder(inner.Length);
                var valid = true;
                for (var i = 0; i < inner.Length; i++)
                {
                    var ch = inner[i];
                    if (ch == '\\' && i + 1 < inner.Length && inner[i + 1] is '`' or '\\')
                    {
                        sb.Append(inner[i + 1]);
                        i++;
                        continue;
                    }
                    if (ch == '`') { valid = false; break; }
                    sb.Append(ch);
                }
                if (valid && sb.Length > 0) target = sb.ToString();
            }
            return "`" + target.Replace("\\", "\\\\").Replace("`", "\\`") + "`";
        }
        var parts = new List<string>();
        var idx = 0;
        var ok = !trimmed.EndsWith('.');
        while (ok && idx < trimmed.Length)
        {
            if (trimmed[idx] == '[')
            {
                idx++;
                var sb = new StringBuilder();
                var closed = false;
                while (idx < trimmed.Length)
                {
                    if (trimmed[idx] == ']')
                    {
                        if (idx + 1 < trimmed.Length && trimmed[idx + 1] == ']') { sb.Append(']'); idx += 2; continue; }
                        closed = true;
                        idx++;
                        break;
                    }
                    sb.Append(trimmed[idx]);
                    idx++;
                }
                if (!closed || sb.Length == 0) { ok = false; break; }
                parts.Add(sb.ToString());
                if (idx < trimmed.Length)
                {
                    if (trimmed[idx] == '.') idx++;
                    else { ok = false; break; }
                }
            }
            else
            {
                var start = idx;
                while (idx < trimmed.Length && trimmed[idx] != '.') idx++;
                var segment = trimmed[start..idx].Trim();
                if (segment.Length == 0) { ok = false; break; }
                parts.Add(segment);
                if (idx < trimmed.Length && trimmed[idx] == '.') idx++;
            }
        }
        if (!ok || parts.Count == 0) return "[" + trimmed.Replace("]", "]]") + "]";
        return string.Join('.', parts.Select(part => "[" + part.Replace("]", "]]") + "]"));
    }

    private void WriteMarkdownText(ReadOnlySpan<byte> text)
    {
        var start = 0;
        for (var i = 0; i < text.Length; i++)
        {
            var b = text[i];
            if (b == '|')
            {
                Write(text[start..i]);
                Write("\\|"u8);
                start = i + 1;
            }
            else if (b == '<')
            {
                Write(text[start..i]);
                Write("&lt;"u8);
                start = i + 1;
            }
            else if (b == '>')
            {
                Write(text[start..i]);
                Write("&gt;"u8);
                start = i + 1;
            }
            else if (b == '\r')
            {
                Write(text[start..i]);
                if (i + 1 < text.Length && text[i + 1] == '\n') i++;
                Write("<br>"u8);
                start = i + 1;
            }
            else if (b == '\n')
            {
                Write(text[start..i]);
                Write("<br>"u8);
                start = i + 1;
            }
            else if (options.Clipboard && b == 0)
            {
                Write(text[start..i]);
                Write(" "u8);
                start = i + 1;
            }
        }
        Write(text[start..]);
    }

    /// <summary>An upper bound on Copy's bytes for rows [first, last] of a page: the stored text (replacements never
    /// lengthen it), 2 bytes per binary byte plus "0x", 4 per NULL, and the separators and ends of line.</summary>
    public static long EstimateCopyRows(in PageView page, int first, int last, ReadOnlySpan<int> selected, int eolBytes) =>
        (long)(last - first + 1) * (selected.Length - 1 + eolBytes) + EstimateCopyCells(page, first, last, selected);

    /// <summary>An upper bound on the bytes of the cells alone, without separators or ends of line.</summary>
    public static long EstimateCopyCells(in PageView page, int first, int last, ReadOnlySpan<int> selected)
    {
        var rows = last - first + 1;
        long bytes = 0;
        foreach (var column in selected)
        {
            var nulls = page.NullCount(column, first, last);
            var span = page.SpanBytes(column, first, last);
            bytes += 4L * nulls + (page.Wire(column) == WireKind.Binary ? 2 * span + 2L * (rows - nulls) : span);
        }
        return bytes;
    }

    /// <summary>An upper bound on a header line's bytes.</summary>
    public static long EstimateHeader(IReadOnlyList<ResultColumn> columns, ReadOnlySpan<int> selected, int eolBytes)
    {
        long bytes = selected.Length - 1 + eolBytes;
        foreach (var column in selected)
            bytes += string.IsNullOrEmpty(columns[column].Name) ? NoColumnName.Length : Encoding.UTF8.GetByteCount(columns[column].Name);
        return bytes;
    }

    /// <summary>An upper bound on what transposed Copy text has besides its cells, for <paramref name="rows"/> source rows:
    /// each line's separators and end, and with headers the first line (<paramref name="names"/>) and each line's name.</summary>
    public static long EstimateTransposed(IReadOnlyList<ResultColumn> columns, ReadOnlySpan<int> selected, int rows, IReadOnlyList<string> names, bool headers, int eolBytes)
    {
        var bytes = (long)selected.Length * (Math.Max(rows - 1, 0) + eolBytes);
        if (!headers) return bytes;
        bytes += NameField.Length + eolBytes;
        foreach (var name in names) bytes += 1 + Encoding.UTF8.GetByteCount(name);
        foreach (var column in selected)
            bytes += 1 + (string.IsNullOrEmpty(columns[column].Name) ? NoColumnName.Length : Encoding.UTF8.GetByteCount(columns[column].Name));
        return bytes;
    }
}
