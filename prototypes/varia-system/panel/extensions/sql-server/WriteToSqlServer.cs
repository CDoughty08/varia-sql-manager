using Panel.Sdk;

namespace SqlServer;

public enum LoadMode
{
    [Help("Inserts the rows. Running it again adds them again.")] Add,
    [Help("Updates the row with the same key and inserts the rest. It deletes nothing. A merge always checks constraints, fires triggers and keeps nulls, so there are no settings for these.")] Merge,
    [Help("Empties the table and loads it, in one transaction. If the load fails, the old rows are still there.")] Replace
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

    [Section("Columns"), Default(false), Help("Yes: an identity column gets the incoming numbers. No: the table numbers the rows. Without such a column this changes nothing.")]
    public bool KeepIdentity { get; set; }

    [Label("Column mappings"), Describe(nameof(FindColumns), nameof(Target), nameof(Table)), Help("Columns are matched by name unless you map them.")]
    public ColumnMap? Map { get; set; }

    [Section("How"), Default(5000), Range(0, 1_000_000), Help("How many rows are sent at a time. With 0, all rows go in one batch. Whatever the number, the load is committed once, at its end.")]
    public int BatchSize { get; set; }

    [Default(false), Help("Locks the whole table until the load has ended, so others who write to it wait. Faster for a large load into an empty table.")]
    public bool TableLock { get; set; }

    [ShowIf(nameof(Mode), LoadMode.Add, LoadMode.Replace), Default(true), Help("Yes: CHECK and FOREIGN KEY constraints are checked. No: they are not, and the server no longer trusts them. UNIQUE and NOT NULL always hold.")]
    public bool CheckConstraints { get; set; }

    [ShowIf(nameof(Mode), LoadMode.Add, LoadMode.Replace), Default(true), Help("Yes: the INSERT triggers of the table run, once for each batch. No: they do not run.")]
    public bool FireTriggers { get; set; }

    [ShowIf(nameof(Mode), LoadMode.Add, LoadMode.Replace), Default(true), Help("Yes: an incoming null stays null. No: the column gets its default instead, if it has one.")]
    public bool KeepNulls { get; set; }

    public static async Task<ChoicePage> Tables(Draft<WriteToSqlServer> now, Search search, CancellationToken stop)
        => now.Known(s => s.Target, out var target) ? await Catalog.FindTables(target, search, stop) : ChoicePage.AskFor(nameof(Target));

    public static async Task<Columns> FindColumns(Draft<WriteToSqlServer> now, CancellationToken stop)
        => !now.Known(s => s.Target, out var target) ? Columns.AskFor(nameof(Target))
            : !now.Known(s => s.Table, out var table) ? Columns.AskFor(nameof(Table))
            : await Catalog.FindColumns(target, table, stop);

    [View("Exact SQL", "sql", Help = "What is sent to the server with these settings. Nothing runs when you look at it.")]
    public static Task<Shown> Sql(Draft<WriteToSqlServer> now, CancellationToken stop) => Task.FromResult(WriteSql.Of(now));
}
