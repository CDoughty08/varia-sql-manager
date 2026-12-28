using System.Globalization;

/// <summary>What the page says about your own SQL in a transaction: which SQL Rune marks by itself, and what the mark is good for.</summary>
static class OwnSql
{
    /// <summary>Ends: it has to be marked, and the server really ends the transaction or opens one more inside it.</summary>
    private enum Kind { Plain, Marked, Ends }

    private static readonly (Kind Kind, string Sql)[] Texts =
    [
        // Plain, although some of it looks as if it were not.
        (Kind.Plain, "SELECT 1"), (Kind.Plain, "SELECT 'COMMIT'"), (Kind.Plain, "-- COMMIT\nSELECT 1"), (Kind.Plain, "/* /* */ COMMIT */ SELECT 1"), (Kind.Plain, "SELECT 1 AS [COMMIT; EXEC dbo.Commits]"),
        (Kind.Plain, "SELECT 1 AS \"COMMIT\""), (Kind.Plain, "SELECT '\nGO\nEXEC dbo.Commits\n'"), (Kind.Plain, "SELECT 1\nGO\nSELECT 2"), (Kind.Plain, "DECLARE @COMMIT int = 1; SET @COMMIT += 1; SELECT @COMMIT"),
        (Kind.Plain, "INSERT dbo.Quiet VALUES (1)"), (Kind.Plain, "INSERT dbo.Quiet SELECT value FROM GENERATE_SERIES(1, 3)"), (Kind.Plain, "UPDATE q SET id = 2 FROM dbo.Quiet AS q"),
        (Kind.Plain, "WITH q AS (SELECT * FROM dbo.Quiet) DELETE q"), (Kind.Plain, "MERGE dbo.Quiet AS q USING (VALUES (1)) AS v (id) ON q.id = v.id WHEN NOT MATCHED THEN INSERT VALUES (v.id);"),
        (Kind.Plain, "SELECT id INTO #copy FROM dbo.Quiet"), (Kind.Plain, "SELECT value FROM STRING_SPLIT('a,b', ',')"), (Kind.Plain, "SELECT * FROM OPENJSON('[1]')"),
        (Kind.Plain, "SET NOCOUNT ON; WAITFOR DELAY '00:00:00.010'"), (Kind.Plain, "IF 1 = 1 SELECT 1 ELSE PRINT 'x'"), (Kind.Plain, "DECLARE @i int = 0; WHILE @i < 3 BEGIN SET @i += 1; CONTINUE END"),
        (Kind.Plain, "SELECT CASE 1 WHEN 1 THEN -1 END, CASE WHEN 1 = 1 THEN 1 END, IIF(1 = 1, 1, 2), NULLIF(1, 2), COALESCE(NULL, 1), LEFT('a', 1), RIGHT('a', 1), ABS(-1), @@ROWCOUNT, CURRENT_TIMESTAMP, (SELECT 1), JSON_OBJECT('a': 1)"),
        (Kind.Plain, "SELECT CAST('1' AS int) AS a, TRY_CAST('1' AS int) AS b, CONVERT(int, '1') AS c, TRY_CONVERT(int, '1') AS d, PARSE('1' AS int) AS e, TRY_PARSE('1' AS int) AS f, SYSUTCDATETIME() AT TIME ZONE 'UTC' AS g, IDENTITY(int) AS h INTO #values"),
        (Kind.Plain, "SELECT NEXT VALUE FOR dbo.Numbers"), (Kind.Plain, "RAISERROR('x', 16, 1) WITH NOWAIT; RETURN"), (Kind.Plain, "INSERT dbo.SideFunction() VALUES ('rollback')"), (Kind.Plain, "SELECT 1 / 0"),
        // It ends the transaction, however well it hides.
        (Kind.Ends, "COMMIT"), (Kind.Ends, "ROLLBACK"), (Kind.Ends, "commit work"), (Kind.Ends, "BEGIN TRANSACTION"), (Kind.Ends, "SELECT 1 COMMIT"), (Kind.Ends, "SELECT 1COMMIT"), (Kind.Ends, "SELECT 1 a;;;COMMIT"),
        (Kind.Ends, "SELECT 'it''s' COMMIT"), (Kind.Ends, "SELECT ']' AS [a]]b] COMMIT"), (Kind.Ends, "/* /* */ */ COMMIT"), (Kind.Ends, "-- x\rCOMMIT"), (Kind.Ends, "(SELECT 1) COMMIT"),
        (Kind.Ends, "IF 1 = 1 COMMIT"), (Kind.Ends, "WHILE 1 = 1 BEGIN COMMIT BREAK END"), (Kind.Ends, "BEGIN TRY SELECT 1 / 0 END TRY BEGIN CATCH ROLLBACK END CATCH"), (Kind.Ends, "GOTO a; a: COMMIT"),
        (Kind.Ends, "EXEC dbo.Commits"), (Kind.Ends, "dbo.Commits"), (Kind.Ends, "Commits; SELECT 1"), (Kind.Ends, "/* first */ dbo.Commits"), (Kind.Ends, "EXEC ('COMMIT')"),
        (Kind.Ends, "EXEC sp_executesql N'COMMIT'"), (Kind.Ends, "DECLARE @p sysname = 'dbo.Commits'; EXEC @p"), (Kind.Ends, "DECLARE @s varchar(20) = 'COM' + 'MIT'; EXEC (@s)"),
        // It can go on after a trigger has rolled the transaction back.
        (Kind.Marked, "BEGIN TRY SELECT 1 / 0 END TRY BEGIN CATCH THROW END CATCH"), (Kind.Marked, "BEGIN TRY SELECT 1 / 0 END TRY BEGIN CATCH PRINT 'x' END CATCH"), (Kind.Marked, "IF 1 = 1 BEGIN BEGIN TRY SELECT 1 END TRY BEGIN CATCH END CATCH END"),
        // It may act outside the transaction, or Rune cannot read it. Not all of it could run here.
        (Kind.Marked, "SELECT AI_GENERATE_EMBEDDINGS(a USE MODEL M) FROM dbo.t"), (Kind.Marked, "UPDATE dbo.t SET a = AI_GENERATE_EMBEDDINGS(b USE MODEL M)"), (Kind.Marked, "SELECT 1 WHERE EXISTS (SELECT AI_GENERATE_EMBEDDINGS('a' USE MODEL M))"),
        // A message in the log of the server can start a job. One with a number is written there if its owner said so.
        (Kind.Marked, "RAISERROR('x', 10, 1) WITH LOG"), (Kind.Marked, "RAISERROR('x', 10, 1) WITH NOWAIT, LOG"), (Kind.Marked, "RAISERROR(50005, 10, 1)"), (Kind.Marked, "DECLARE @n int = 50005; RAISERROR(@n, 10, 1)"),
        (Kind.Marked, "INSERT dbo.Quiet EXEC dbo.Works"), (Kind.Marked, "INSERT dbo.Quiet EXEC ('SELECT 1')"), (Kind.Marked, "SELECT 1\nGO\ndbo.Commits"), (Kind.Marked, "SELECT 1\nGO -- x\ndbo.Commits"), (Kind.Marked, "SELECT 1\nGO 2\nSELECT 2"),
        // The ODBC driver, and so sqlcmd, turns this into a call. The .NET driver does not.
        (Kind.Marked, "{call dbo.Commits}"), (Kind.Marked, "SELECT 1; dbo.Commits"), (Kind.Marked, "EXEC msdb.dbo.sp_start_job 'x'"), (Kind.Marked, "EXEC (N'SELECT 1') AT anotherServer"), (Kind.Marked, "SELECT * FROM anotherServer.db.dbo.t"),
        (Kind.Marked, "INSERT anotherServer.db.dbo.t VALUES (1)"), (Kind.Marked, "SELECT 1 WHERE EXISTS (SELECT * FROM anotherServer.db.dbo.t)"), (Kind.Marked, "SELECT * FROM OPENQUERY(anotherServer, 'x')"),
        (Kind.Marked, "DELETE OPENQUERY(anotherServer, 'x')"), (Kind.Marked, "SELECT * FROM OPENROWSET('a', 'b', 'c')"), (Kind.Marked, "SELECT * FROM OPENDATASOURCE('a', 'b').d.dbo.t"),
        (Kind.Marked, "WAITFOR (RECEIVE * FROM q)"), (Kind.Marked, "SEND ON CONVERSATION @h ('x')"), (Kind.Marked, "SAVE TRANSACTION s"), (Kind.Marked, "SET IMPLICIT_TRANSACTIONS ON"), (Kind.Marked, "SET NOCOUNT, XACT_ABORT OFF"),
        (Kind.Marked, "TRUNCATE TABLE dbo.Quiet"), (Kind.Marked, "CREATE TABLE #t (id int)"), (Kind.Marked, "CREATE PROCEDURE dbo.New AS COMMIT"), (Kind.Marked, "USE master"), (Kind.Marked, "BACKUP DATABASE x TO DISK = 'x'"),
        (Kind.Marked, "SELECT $(name)"), (Kind.Marked, "COMIT"), (Kind.Marked, "SELECT FROM")
    ];

    public static async Task AllAsync(Proof proof)
    {
        await using var coordinator = await CoordinatorHost.StartAsync();
        await TextsAsync(proof);
        await StopsAsync(proof);
        await CharactersAsync(proof);
        await FunctionAsync(proof);
        await EndsAsync(proof, coordinator);
        await LateAsync(proof, coordinator);
    }

    /// <summary>A function cannot end the transaction, but it may call an extended procedure, and that acts outside.</summary>
    private static async Task FunctionAsync(Proof proof)
    {
        var admin = (SqlServerTarget)proof.Target;
        string message = "varia-proof-" + Guid.NewGuid().ToString("N");
        await admin.ScalarAsync($"CREATE FUNCTION dbo.WritesTheLog() RETURNS int AS BEGIN EXEC master.dbo.xp_logevent 60000, N'{message}', informational; RETURN 1 END");
        const string sql = "SELECT dbo.WritesTheLog()";
        bool open;
        string? error;
        await using (var load = await admin.BeginAsync("function", "function"))
        {
            (error, _) = await load.RunAsync(sql, false);
            open = (await load.LookInsideAsync()).StillOpen;
        }
        bool written = await admin.ScalarAsync($"EXEC sys.sp_readerrorlog 0, 1, N'{message}'") is not null;
        proof.Case("a limit: a function that calls an extended procedure is read as plain, and what it wrote to the server's log stays after a rollback", admin.WhyMarked(sql) is null && error is null && open && written,
            $"{admin.WhyMarked(sql) ?? "plain"}, {error ?? "no error"}, {(written ? "the message is there" : "no message")}");
    }

    private static string Short(string sql) => sql.ReplaceLineEndings("\\n");

    /// <summary>Runs SQL in a load that is thrown away. Ends: committed, or one more transaction is open. A rollback by an error is neither.</summary>
    private static async Task<(bool Ends, bool RolledBack)> TryAsync(ITarget target, string sql)
    {
        await using var load = await target.BeginAsync("text", "text");
        await load.RunAsync(sql, false);
        var inside = await load.LookInsideAsync();
        bool rolledBack = !inside.StillOpen && await load.WasCommittedAsync() == false;
        return (inside.Extra > 0 || !inside.StillOpen && !rolledBack, rolledBack);
    }

    private static async Task TextsAsync(Proof proof)
    {
        var target = ITarget.Of(proof.Sees);
        var misread = Texts.Where(text => target.WhyMarked(text.Sql) is null != (text.Kind == Kind.Plain)).Select(text => Short(text.Sql)).ToList();
        proof.Case("Rune leaves only plain SQL without a mark", misread.Count == 0, $"{Texts.Length - misread.Count} of {Texts.Length} read as expected{string.Concat(misread.Select(sql => "; " + sql))}");
        var bad = new List<string>();
        foreach (var (kind, sql) in Texts.Where(text => text.Kind != Kind.Marked))
        {
            var (ends, rolledBack) = await TryAsync(target, sql);
            if (kind == Kind.Plain ? ends : !ends && !rolledBack) bad.Add(Short(sql));
        }
        proof.Case("the server agrees: what is plain never ends the transaction, and what hides an end has one", bad.Count == 0,
            $"{Texts.Count(text => text.Kind == Kind.Plain)} plain, {Texts.Count(text => text.Kind == Kind.Ends)} that end it{string.Concat(bad.Select(sql => "; wrong: " + sql))}");
    }

    /// <summary>A trigger may refuse a row by rolling back. Every kind of plain SQL has to stop there, because what comes next would commit by itself.</summary>
    private static async Task StopsAsync(Proof proof)
    {
        const string first = "INSERT dbo.Side VALUES ('rollback')", next = "INSERT dbo.Loaded (step, attempt, n, note) VALUES (@step, @attempt, 1, '')", caught = "BEGIN TRY {0} END TRY BEGIN CATCH END CATCH; {1}";
        string[] forms =
        [
            "{0}; {1}", "{0}\n{1}", "IF 1 = 1 {0}; {1}", "IF 1 = 1 BEGIN {0} END; {1}", "BEGIN {0} END; {1}", "SET NOCOUNT ON; {0}; {1}", "RAISERROR('x', 16, 1); {0}; {1}", "WAITFOR DELAY '00:00:00.010'; {0}; {1}",
            "DECLARE @i int = 0; WHILE @i < 2 BEGIN SET @i += 1; IF @i = 1 {0} ELSE {1} END", caught
        ];
        var target = ITarget.Of(proof.Sees);
        var wentOn = new List<string>();
        foreach (string form in forms)
        {
            string sql = string.Format(form, first, next), step = Guid.NewGuid().ToString("N");
            await using (var load = await target.BeginAsync(step, step)) await load.RunAsync(sql, true);
            if ((await proof.Target.TruthAsync(step)).Count > 0) wentOn.Add(form);
        }
        proof.Case("plain SQL stops when a trigger rolls back, and only SQL that catches the error goes on", wentOn.SequenceEqual([caught]) && forms.All(form => target.WhyMarked(string.Format(form, first, next)) is null == (form != caught)), $"{forms.Length} forms, went on: {string.Join(" and ", wentOn)}");
    }

    /// <summary>The parser and the server may not agree on which characters are a space or end a comment.</summary>
    private static async Task CharactersAsync(Proof proof)
    {
        UnicodeCategory[] odd = [UnicodeCategory.Control, UnicodeCategory.Format, UnicodeCategory.SpaceSeparator, UnicodeCategory.LineSeparator, UnicodeCategory.ParagraphSeparator];
        char[] characters = [.. Enumerable.Range(0, 0x10000).Select(number => (char)number).Where(one => odd.Contains(char.GetUnicodeCategory(one)))];
        string[] forms = ["IF 1 = 0 SELECT 1 a{0}COMMIT", "IF 1 = 0 SELECT 1 {0}COMMIT", "-- x{0}COMMIT", "/* *{0}/ COMMIT --*/", "IF 1 = 0 SELECT 'a{0}COMMIT --'"];
        var target = ITarget.Of(proof.Sees);
        string[] plain = [.. forms.SelectMany(form => characters.Select(one => form.Replace("{0}", one.ToString()))).Where(sql => target.WhyMarked(sql) is null)];
        var wrong = new List<string>();
        foreach (string sql in plain) if ((await TryAsync(target, sql)).Ends) wrong.Add(string.Join(' ', sql.Where(one => one is < ' ' or > '~').Select(one => $"U+{(int)one:X4}")) + " in " + Short(sql));
        proof.Case("no unusual character hides a COMMIT", plain.Length > 100 && wrong.Count == 0, $"{characters.Length} characters at {forms.Length} places, {plain.Length} read as plain{string.Concat(wrong.Take(20).Select(one => "; wrong: " + one))}");
    }

    private static async Task EndsAsync(Proof proof, CoordinatorHost coordinator)
    {
        const string sentence = "SQL that ends the transaction gives Unknown", hides = "SQL that hides what it did is Unknown when it fails", open = "SQL that leaves the transaction open is no Unknown";
        const int all = WorkerSettings.Rows;
        var plain = Sentences.Plain;
        (string Name, WorkerSettings Settings, State State, int Rows, bool Dies)[] cases =
        [
            ($"{sentence}: COMMIT", plain with { Sql = "COMMIT" }, State.Unknown, all, false),
            ($"{sentence}: ROLLBACK", plain with { Sql = "ROLLBACK" }, State.Unknown, 0, false),
            ($"{sentence}: COMMIT and then a new transaction", plain with { Sql = "COMMIT; BEGIN TRANSACTION" }, State.Unknown, all, false),
            ($"{sentence}: COMMIT, sent with a value", plain with { Sql = "COMMIT", WithValue = true }, State.Unknown, all, false),
            ($"{sentence}: COMMIT and then an error", plain with { Sql = "COMMIT; THROW 50000, 'no', 1;" }, State.Unknown, all, false),
            ($"{sentence}: COMMIT and then its process dies", plain with { Sql = "COMMIT" }, State.Unknown, all, true),
            ($"{sentence}: a procedure that commits", plain with { Sql = "EXEC dbo.Commits" }, State.Unknown, all, false),
            ($"{sentence}: a procedure that commits, called without EXEC", plain with { Sql = "dbo.Commits" }, State.Unknown, all, false),
            ($"{sentence}: makes a table, and a trigger of the database commits", plain with { Sql = "SELECT 1 AS a INTO work.Made1" }, State.Unknown, all, false),
            ($"{sentence}: marked by a person, fires a trigger that commits", plain with { Sql = Commits, Marked = true }, State.Unknown, all, false),
            ($"{sentence}: not marked, fires a trigger that commits", plain with { Sql = Commits }, State.Unknown, all, false),
            ($"{sentence}: no SQL of your own, but the load fires a trigger that commits", plain with { Trigger = "commit" }, State.Unknown, all / 2, false),
            ($"{sentence}: catches the error of a trigger that rolled back, writes and then fails", plain with { Sql = $"{Caught}; {Rows}; THROW 50000, 'no', 1;", WithValue = true }, State.Unknown, all, false),
            ($"{sentence}: catches the error of a trigger that rolled back, writes and ends well", plain with { Sql = $"{Caught}; {Rows}", WithValue = true }, State.Unknown, all, false),
            ($"{open}: its own BEGIN and COMMIT", plain with { Sql = "BEGIN TRANSACTION; COMMIT" }, State.Committed, all, false),
            ($"{open}: back to a savepoint", plain with { Sql = "SAVE TRANSACTION s; ROLLBACK TRANSACTION s" }, State.Committed, all, false),
            ($"{open}: a procedure that Rune marks and that commits nothing", plain with { Sql = "EXEC dbo.Works" }, State.Committed, all, false),
            ("SQL that fires a trigger that rolls back fails", plain with { Sql = "INSERT dbo.Side VALUES ('rollback')" }, State.Failed, 0, false),
            ("SQL that fires a trigger that rolls back fails, sent with a value", plain with { Sql = "INSERT dbo.Side VALUES ('rollback')", WithValue = true }, State.Failed, 0, false),
            ("plain SQL that fails is Failed", plain with { Sql = "SELECT 1 / 0" }, State.Failed, 0, false),
            ($"{hides}: a procedure", plain with { Sql = "EXEC dbo.Fails" }, State.Unknown, 0, false),
            ($"{hides}: a procedure, and the error leaves the transaction open", plain with { Sql = "SET XACT_ABORT OFF; EXEC dbo.Fails" }, State.Unknown, 0, false),
            ($"{hides}: INSERT ... EXEC", plain with { Sql = "INSERT dbo.Quiet EXEC dbo.Fails" }, State.Unknown, 0, false),
            ($"{hides}: TRY ... CATCH with only a THROW", plain with { Sql = "BEGIN TRY DECLARE @i int = 1 / 0 END TRY BEGIN CATCH THROW END CATCH" }, State.Unknown, 0, false),
            ($"{hides}: TRY ... CATCH that went on after a trigger rolled back, and a person took the mark away", plain with { Sql = $"{Caught}; {Rows}; THROW 50000, 'no', 1;", WithValue = true, Marked = false }, State.Unknown, all, false),
            ($"{hides}: a procedure, and a person took the mark away", plain with { Sql = "EXEC dbo.Fails", Marked = false }, State.Unknown, 0, false),
            ("marked SQL without a procedure is Failed if the error leaves the transaction open", plain with { Sql = "SET XACT_ABORT OFF; SELECT 1 / 0" }, State.Failed, 0, false),
            ("SQL with a typing mistake is Failed", plain with { Sql = "SELECT FROM" }, State.Failed, 0, false),
            ("SQL that begins a transaction and leaves it open fails, and Rune rolls back", plain with { Sql = "BEGIN TRANSACTION" }, State.Failed, 0, false)
        ];
        await proof.SideBySideAsync(cases.Select(one => (Func<Task>)(async () =>
        {
            var run = await Sentences.OnceAsync(proof, coordinator, one.Settings, one.Dies ? "ran" : null, (machine, _) => { machine.Kill(); return Task.CompletedTask; });
            // A load that failed for another reason proves nothing about the SQL.
            bool because = one.State != State.Failed || run.Attempt.Why?.StartsWith("the SQL", StringComparison.Ordinal) == true;
            proof.Case(one.Name, run.Attempt.State == one.State && run.Rows == one.Rows && because, $"{run.Attempt.State}, {run.Rows} rows: {run.Attempt.Why}");
        })));

        // Without the look at how many transactions are open, the load would be lost and called committed. The checker has to see that.
        var lost = await Sentences.OnceAsync(proof, coordinator, plain with { Sql = "BEGIN TRANSACTION", Mistake = "ignores extra" });
        proof.Case("mistake: Rune does not look for a transaction that the SQL left open", lost.Attempt.State == State.Committed && lost.Rows == 0, $"{lost.Attempt.State}, {lost.Rows} rows");

        // The line to the database is cut after the COMMIT, while the same SQL still runs.
        foreach (var (name, settings) in new[] { ($"{sentence}: COMMIT and then the line to the database is cut", plain with { Sql = "COMMIT; WAITFOR DELAY '00:00:05'" }), ($"{hides}: SQL put together at run time commits, a person took the mark away, and the line to the database is cut", plain with { Sql = "EXEC ('COMMIT; BEGIN TRANSACTION'); WAITFOR DELAY '00:00:05'", Marked = false }) })
        {
            var cut = await Sentences.OnceAsync(proof, coordinator, settings, "half", (machine, id) => { _ = OnceRowsAreThereAsync(proof, machine, machine.Database.Cut); return Task.CompletedTask; });
            proof.Case(name, cut.Attempt.State == State.Unknown && cut.Rows == all && cut.Attempt.Why?.StartsWith("the SQL", StringComparison.Ordinal) != true, $"{cut.Attempt.State}, {cut.Rows} rows: {cut.Attempt.Why?.ReplaceLineEndings(" ")}");
        }

        // "In the second case, always a person", also for a step that is set to run again.
        var way = Way.All.First(way => way is { Choice: Choice.RunItAgain, Replace: false });
        var step = new StepRun(coordinator, proof.Sees, way);
        await step.RunAsync(special: plain with { Sql = "COMMIT" });
        var (verdict, what) = await Checker.JudgeAsync(coordinator, proof.Target, step, way);
        proof.Case($"{sentence}: a person decides, also if the step is set to run again", verdict == Verdict.Right && step.Attempts.Count == 1, what);

        // Failed would run it again, and each try would add its rows.
        way = Way.All.First(way => way is { Choice: Choice.MyOwnCheck, Sees: true });
        step = new StepRun(coordinator, proof.Sees, way);
        await step.RunAsync(special: plain with { Sql = $"{Caught}; {Rows}; THROW 50000, 'no', 1;", WithValue = true });
        (verdict, what) = await Checker.JudgeAsync(coordinator, proof.Target, step, way);
        proof.Case("a whole step that catches the error of a trigger that rolled back is not doubled", verdict == Verdict.Right && step.Attempts.Count == 1, $"{what}, {step.Attempts.Count} attempts");
    }

    /// <summary>SQL Server gives the same error whether a trigger committed or rolled back.</summary>
    public const string Commits = "INSERT dbo.Side VALUES ('commit')";

    /// <summary>The trigger refuses the row and rolls back, and the SQL goes on. What it then writes commits by itself.</summary>
    public const string Caught = "BEGIN TRY INSERT dbo.Side VALUES ('rollback') END TRY BEGIN CATCH END CATCH", Rows = "INSERT dbo.Loaded (step, attempt, n, note) SELECT @step, @attempt, value, '' FROM GENERATE_SERIES(1, 100)";

    /// <summary>Does something as soon as committed rows of the step can be seen, while its worker still waits for the database.</summary>
    public static async Task OnceRowsAreThereAsync(Proof proof, Machine machine, Action action)
    {
        while (await proof.Target.CountAsync(machine.Step) == 0) await Task.Delay(50);
        action();
    }

    /// <summary>The SQL is still running when the limit closes the attempt, and commits a moment later.</summary>
    private static async Task LateAsync(Proof proof, CoordinatorHost coordinator)
    {
        const string closed = "a closed attempt can never commit", unknown = "SQL that ends the transaction gives Unknown", wait = "WAITFOR DELAY '00:00:05'; ";
        const string commit = wait + "COMMIT", hidden = "DECLARE @s varchar(20) = 'COM' + 'MIT'; " + wait + "EXEC (@s)", trigger = wait + Commits;
        (string Name, WorkerSettings Settings, bool Asks)[] cases =
        [
            ($"{closed}: Rune marks SQL that commits, so it is Unknown and not closed", Sentences.Plain with { Sql = commit }, true),
            ($"{closed}: Rune marks SQL that puts its COMMIT together at run time", Sentences.Plain with { Sql = hidden }, true),
            ($"{closed}: Rune marks SQL that catches the error of a trigger that rolled back, and writes later", Sentences.Plain with { Sql = $"{Caught}; {wait}{Rows}", WithValue = true }, true),
            ($"{closed}: SQL that commits, and a person took the mark away", Sentences.Plain with { Sql = commit, Marked = false }, false),
            ($"{closed}: SQL that is not marked and fires a trigger that commits is Unknown and not closed", Sentences.Plain with { Sql = trigger }, true),
            ($"{closed}: SQL that writes through a function and fires a trigger that commits is Unknown and not closed", Sentences.Plain with { Sql = wait + "INSERT dbo.SideFunction() VALUES ('commit')" }, true),
            ($"{closed}: SQL that makes a table, and a trigger of the database commits, is Unknown and not closed", Sentences.Plain with { Sql = wait + "SELECT 1 AS a INTO work.Made2" }, true),
            ($"{unknown}: marked by a person, and it fires a trigger that commits after contact was lost", Sentences.Plain with { Sql = trigger, Marked = true }, true)
        ];
        await proof.SideBySideAsync(cases.Select(one => (Func<Task>)(async () =>
        {
            var (late, atClosing) = await LoseAsync(proof, coordinator, one.Settings, one.Asks);
            proof.Case(one.Name, one.Asks ? late.Attempt.State == State.Unknown && late.Rows == WorkerSettings.Rows : late.Attempt.State == State.Closed && late.Rows == 0,
                $"{late.Attempt.State} with {atClosing} rows, and later {late.Rows} rows, {(late.Attempt.Alert is null ? "no alert" : "an alert")}");
        })));
    }

    /// <summary>Contact is lost, at the first permission if there is one before the SQL, and comes back once the attempt is over.</summary>
    public static async Task<((Attempt Attempt, int Rows, List<string> Said) Late, int AtClosing)> LoseAsync(Proof proof, CoordinatorHost coordinator, WorkerSettings settings, bool asks)
    {
        var atClosing = new TaskCompletionSource<int>();
        var late = await Sentences.OnceAsync(proof, coordinator, settings, asks ? "asking" : "half", (machine, id) =>
        {
            var lost = Sentences.LoseContactAsync(machine, asks);
            _ = Task.Run(async () =>
            {
                await lost;
                await coordinator.UntilOverAsync(id);
                atClosing.SetResult(await proof.Target.CountAsync(machine.Step));
                machine.Beside.Set(Line.Pass);
            });
            return Task.CompletedTask;
        });
        return (late, await atClosing.Task.WaitAsync(TimeSpan.FromSeconds(30)));
    }
}
