using System.Diagnostics;
using Microsoft.Data.SqlClient;

/// <summary>What two of the rules cost: the row in a temporary table that tells how the transaction ended, and the look for triggers.</summary>
static class Cost
{
    private const int Lanes = 8, Tables = 3000, Names = 20;

    /// <summary>On the SQL Server of this computer, by shared memory and with the login of Windows, in a database of its own that is dropped
    /// again. VARIA_TEST_SQL_SERVER names it.</summary>
    public static async Task HereAsync()
    {
        string name = $"VariaScratch_commit_{Guid.NewGuid():N}"[..32];
        var server = new Server("sqlserver", Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SERVER") ?? throw new InvalidOperationException("VARIA_TEST_SQL_SERVER is not set."), 0, "", "", name);
        var target = new SqlServerTarget(server);
        await using var master = await target.OpenAsync(database: "master");
        await SqlServerTarget.ScalarAsync(master, null, $"CREATE DATABASE [{name}]");
        try
        {
            await target.ScalarAsync("EXEC sys.sp_addextendedproperty @name = N'varia.scratch', @value = 1");
            await target.ScalarAsync(SqlServerTarget.LoadedTable);
            Console.WriteLine($"  {await target.VersionAsync()}");
            await MeasureAsync(target, 1500, text => Console.WriteLine($"  {text}"), (name, passed, detail) => Console.WriteLine($"  {(passed ? "yes" : "NO ")}  {name} ({detail})"));
        }
        finally { await SqlServerTarget.ScalarAsync(master, null, $"ALTER DATABASE [{name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [{name}]"); }
    }

    private static string Times(List<double> times)
    {
        times.Sort();
        return FormattableString.Invariant($"{times[times.Count / 2]:0.00} ms in the middle, {times[times.Count * 99 / 100]:0.00} ms at 99 %");
    }

    private static async Task<double> TimeAsync(Func<Task> what)
    {
        long start = Stopwatch.GetTimestamp();
        await what();
        return Stopwatch.GetElapsedTime(start).TotalMilliseconds;
    }

    public static async Task MeasureAsync(SqlServerTarget target, int rounds, Action<string> say, Action<string, bool, string?> give, SqlServerTarget? ordinary = null)
    {
        // Many tables, half of them with a trigger, so that the look has something to search.
        await target.ScalarAsync($"""
            SET NOCOUNT ON; SET XACT_ABORT ON;
            BEGIN TRANSACTION;
            DECLARE @i int = 0, @sql nvarchar(400);
            WHILE @i < {Tables}
            BEGIN
              SET @sql = CONCAT('CREATE TABLE dbo.Many', @i, ' (id int PRIMARY KEY, a int, b int)'); EXEC (@sql);
              IF @i % 2 = 0 BEGIN SET @sql = CONCAT('CREATE TRIGGER dbo.OnMany', @i, ' ON dbo.Many', @i, ' AFTER DELETE AS RETURN'); EXEC (@sql); END;
              SET @i += 1;
            END;
            COMMIT;
            """);

        // A whole load with its connection, with the row and without it, by turns.
        async Task<double> LoadAsync(bool knows) => await TimeAsync(async () =>
        {
            string step = Guid.NewGuid().ToString("N");
            await using var load = await target.BeginAsync(step, step, knows);
            await load.AddRowsAsync(0, WorkerSettings.Rows);
            await load.CommitAsync();
        });
        foreach (int lanes in new[] { 1, Lanes })
        {
            List<double>[] times = [[], []];
            await Task.WhenAll(Enumerable.Range(0, lanes).Select(lane => Task.Run(async () =>
            {
                for (int i = 0; i < rounds / lanes * 2; i++)
                {
                    int knows = (i + lane) % 2;
                    double took = await LoadAsync(knows == 1);
                    // The first ones only warm up.
                    if (i >= 40) lock (times) times[knows].Add(took);
                }
            })));
            give($"the cost of the temporary table is measured, {lanes} side by side", times.All(one => one.Count > 50), $"{times[0].Count} loads of {WorkerSettings.Rows} rows: without it {Times(times[0])}; with it {Times(times[1])}");
        }

        await using (var one = await target.OpenAsync())
        {
            await SqlServerTarget.ScalarAsync(one, null, "CREATE TABLE #varia_end (committed bit NOT NULL)");
            await SqlServerTarget.ScalarAsync(one, null, "INSERT #varia_end VALUES (1)");
            say($"it takes {await SqlServerTarget.ScalarAsync(one, null, "SELECT used_page_count * 8 FROM tempdb.sys.dm_db_partition_stats WHERE object_id = OBJECT_ID('tempdb..#varia_end')")} KB in tempdb");
        }

        // After an error, the row is read.
        List<double> ends = [], looks = [], many = [];
        bool right = true;
        for (int i = 0; i < 300; i++)
        {
            await using var load = await target.BeginAsync("end", "end");
            await load.RunAsync("SELECT 1 / 0", false);
            double took = await TimeAsync(async () => right &= await load.WasCommittedAsync() == false);
            if (i >= 40) ends.Add(took);
        }
        give("the cost of asking how the transaction ended is measured", right, Times(ends));

        // The look, for a table without a trigger, which has to go through everything, and for SQL that names many of them.
        string all = string.Join("; ", Enumerable.Range(0, Names).Select(i => $"INSERT dbo.Many{i * 2 + 1} VALUES (1, 1, 1)"));
        await using (var load = await target.BeginAsync("look", "look"))
            for (int i = 0; i < rounds; i++)
            {
                string? found = null, foundInAll = null;
                double took = await TimeAsync(async () => found = await load.WhyAskFirstAsync(null, false, $"INSERT dbo.Many{i % (Tables / 2) * 2 + 1} VALUES (1, 1, 1)"));
                double tookAll = await TimeAsync(async () => foundInAll = await load.WhyAskFirstAsync(null, false, all));
                right &= found is null && foundInAll is null;
                if (i < 40) continue;
                looks.Add(took);
                many.Add(tookAll);
            }
        give("the cost of the look for triggers is measured", right, $"among {Tables} tables, reading the SQL included: one table {Times(looks)}; {Names} tables {Times(many)}");
        if (ordinary is null) return;
        // An administrator sees everything. For another login the server checks its rights on each trigger and table.
        List<double>[] both = [[], []];
        await using (var administrators = await target.BeginAsync("look", "look"))
        await using (var ordinarys = await ordinary.BeginAsync("look", "look"))
            for (int i = 0; i < rounds * 2; i++)
            {
                string? found = null;
                string sql = $"INSERT dbo.Many{i % (Tables / 2) * 2 + 1} VALUES (1, 1, 1)";
                double took = await TimeAsync(async () => found = await (i % 2 == 0 ? administrators : ordinarys).WhyAskFirstAsync(null, false, sql));
                right &= found is null;
                if (i >= 40) both[i % 2].Add(took);
            }
        give("the cost of the look for triggers is measured for an ordinary login", right, $"one table among {Tables}, by turns: an administrator {Times(both[0])}; a login that may write to every table of the schema {Times(both[1])}");
    }
}
