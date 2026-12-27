using System.Globalization;
using Panel.Sdk;

namespace Files;

public enum Separator { [Label("; semicolon")] Semicolon, [Label(", comma")] Comma, [Label("Tab")] Tab, [Label("| pipe")] Pipe }
public enum Quote { [Label("\"")] Double, [Label("'")] Single, [Label("None")] None }
public enum DecimalMark { [Label("1234,50")] Comma, [Label("1234.50")] Point }
public enum ThousandsMark { [Label("None"), Help("A number with such a mark is an error row.")] None, [Label("1.234")] Point, [Label("1,234")] Comma, [Label("1 234")] Space }
public enum FileEncoding { [Label("UTF-8")] Utf8, [Label("Windows-1252")] Windows1252, [Label("Code page 865")] CodePage865 }
public enum WrongCount
{
    [Label("Error row")] Error,
    [Label("Fill or drop"), Help("Missing values become null, and values that are too many are dropped.")] Adjust
}

[Step("Read a text file", Icon = "file", Help = "Turns the lines of one file into rows.")]
public sealed class ReadTextFile
{
    [Section("What"), Label("Connection"), ConnectionKind("files"), Help("The folder or share that has the file.")]
    public required Connection Folder { get; set; }

    [Label("File"), Choices(nameof(Files)), Help("Pick it from the list, or type its path in the folder.")]
    public required string Path { get; set; }

    [Section("Format"), Fixed("The columns depend on it."), Default(Separator.Semicolon)]
    public Separator Separator { get; set; }

    [Fixed("The columns depend on it."), Default(Quote.Double), Help("What stands around text that holds a separator or the end of a line.")]
    public Quote Quote { get; set; }

    [Default(DecimalMark.Comma), Help("The settings of the computer are never used.")]
    public DecimalMark DecimalMark { get; set; }

    [Default(ThousandsMark.None)]
    public ThousandsMark ThousandsMark { get; set; }

    [Default(FileEncoding.Utf8), Help("Bytes that do not fit give an error row.")]
    public FileEncoding Encoding { get; set; }

    [Label("Header lines"), Default(1), Range(0, 100), Help("The last of them has the names, and columns are matched by name. With 0 they are matched by place.")]
    public int Header { get; set; }

    [Label("Other lines start with"), WhenEmpty("there are none"), Help("Lines after the last row that are no rows, such as one with totals.")]
    public string? OtherLines { get; set; }

    [Label("Wrong number of values"), Default(WrongCount.Error)]
    public WrongCount WrongCount { get; set; }

    [Section("Columns"), Label("Columns"), Needed, Fixed("The steps after it need to know them."), Help("The names and types of the rows."), Button("Read the names from the file", nameof(ReadNames)),
        ColumnType("text"), ColumnType("int"), ColumnType("bigint"), ColumnType("decimal(18,2)"), ColumnType("date", Format = "dd.MM.yyyy"), ColumnType("datetime", Format = "dd.MM.yyyy HH:mm")]
    public ColumnList? Columns { get; set; }

    public static Task<ChoicePage> Files(Draft<ReadTextFile> now, Search search, CancellationToken stop)
    {
        if (!now.Known(s => s.Folder, out var folder)) return Task.FromResult(ChoicePage.AskFor(nameof(Folder)));
        const int page = 100;
        var skip = int.Parse(search.After ?? "0", CultureInfo.InvariantCulture);
        var found = Directory.EnumerateFiles(folder.Text, "*", new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = true })
            .Select(file => System.IO.Path.GetRelativePath(folder.Text, file).Replace('\\', '/')).Where(name => name.Contains(search.Text.Trim(), StringComparison.OrdinalIgnoreCase))
            .Order(StringComparer.OrdinalIgnoreCase).Skip(skip).Take(page + 1).ToList();
        return Task.FromResult(new ChoicePage([.. found.Take(page).Select(name => new Choice(name))], found.Count > page ? $"{skip + page}" : null));
    }

    public static async Task<Change> ReadNames(Draft<ReadTextFile> now, CancellationToken stop)
    {
        if (!now.Known(s => s.Folder, out var folder)) return Change.AskFor(nameof(Folder));
        if (!now.Known(s => s.Path, out var path)) return Change.AskFor(nameof(Path));
        if (!TextFormat.TryOf(now, out var format, out var missing)) return Change.AskFor(missing);
        if (format.Header == 0) return new(null, "The file has no header line, so its columns have no names. Add them by hand.");
        var names = new TextRows(format, await FirstLines.Read(folder.Text, path, stop)).Names();
        now.Known(s => s.Columns, out var list);
        var old = list?.Columns ?? [];
        // What the user has settled stays, and a column that the file does not have is left for the user to see.
        var columns = names.Select(name => old.FirstOrDefault(column => TextRows.Same(column.Name, name)) ?? new RowColumn(name, "text")).ToList();
        var added = columns.Count(column => !old.Contains(column));
        var gone = old.Except(columns).ToList();
        return new(new ColumnList([.. columns, .. gone]), $"The file has {names.Count} columns, and {added} of them are new here." + (gone.Count > 0 ? $" It does not have {string.Join(", ", gone.Select(column => column.Name))}." : ""));
    }

    [Sample("First lines", Help = "The lines as they are, beside the rows they give.")]
    public static async Task<Sample> Rows(Draft<ReadTextFile> now, CancellationToken stop)
    {
        if (!now.Known(s => s.Folder, out var folder)) return Sample.AskFor(nameof(Folder));
        if (!now.Known(s => s.Path, out var path)) return Sample.AskFor(nameof(Path));
        if (!TextFormat.TryOf(now, out var format, out var missing)) return Sample.AskFor(missing);
        now.Known(s => s.Columns, out var list);
        return new TextRows(format, await FirstLines.Read(folder.Text, path, stop)).Sample(list?.Columns ?? []);
    }
}
