using Panel.Sdk;

namespace SqlServer;

public enum LoadMode
{
    [Help("Inserts the rows. Running it again adds them again.")] Add,
    [Help("Updates the row with the same key and inserts the rest. It deletes nothing.")] Merge,
    [Help("Empties the table and loads it, in one transaction. If the load fails, the old rows are still there.")] Replace
}

public enum IdentityValues
{
    [Label("The table numbers the rows")] FromTable,
    [Label("Keep the incoming numbers")] Keep
}

[Step("Write to SQL Server", Icon = "table", Help = "Loads the incoming rows into one table.")]
public sealed class WriteToSqlServer
{
    [Section("What"), Label("Connection"), ConnectionKind("sql-server"), Help("The server and the database to write to.")]
    public required Connection Target { get; set; }

    [Choices(nameof(Tables)), Help("The table that gets the rows. Pick it from the list, or type schema.table.")]
    public required string Table { get; set; }

    [Label("How to load"), Fixed("It decides which settings you see."), Default(LoadMode.Add), Help("What happens to the rows that are already in the table.")]
    public LoadMode Mode { get; set; }

    [Label("Key columns"), ShowIf(nameof(Mode), LoadMode.Merge), Needed, ColumnsOf(nameof(Map), OnlyFilled = true), Help("Rows with the same values in these columns are the same row.")]
    public string[]? Key { get; set; }

    [Section("Columns"), Label("Identity column"), Default(IdentityValues.FromTable), Help("Where the numbers of an identity column come from. Without such a column this changes nothing.")]
    public IdentityValues Identity { get; set; }

    [Label("Column mapping"), Describe(nameof(FindColumns), nameof(Target), nameof(Table)), Help("Columns are matched by name unless you map them.")]
    public ColumnMap? Map { get; set; }

    [Section("How"), Default(5000), Range(1, 1_000_000), Help("How many rows are sent at a time.")]
    public int BatchSize { get; set; }

    [Label("Lock the whole table"), Default(false), Help("Faster for a large load into an empty table. Nobody else can write to it until the load has ended.")]
    public bool LockTable { get; set; }

    public static async Task<ChoicePage> Tables(Draft<WriteToSqlServer> now, Search search, CancellationToken stop)
        => now.Known(s => s.Target, out var target) ? await Catalog.FindTables(target, search, stop) : ChoicePage.AskFor(nameof(Target));

    public static async Task<Columns> FindColumns(Draft<WriteToSqlServer> now, CancellationToken stop)
        => !now.Known(s => s.Target, out var target) ? Columns.AskFor(nameof(Target))
            : !now.Known(s => s.Table, out var table) ? Columns.AskFor(nameof(Table))
            : await Catalog.FindColumns(target, table, stop);

    [View("Exact SQL", "sql", Help = "What is sent to the server with these settings. Nothing runs when you look at it.")]
    public static Task<Shown> Sql(Draft<WriteToSqlServer> now, CancellationToken stop) => Task.FromResult(WriteSql.Of(now));
}
