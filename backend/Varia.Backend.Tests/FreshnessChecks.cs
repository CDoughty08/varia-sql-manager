using System.Globalization;
using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.Explorer;
using Varia.Backend.Protocol;
using Varia.Backend.Search;
using static Varia.Backend.Tests.BigQueryReloadChecks;

namespace Varia.Backend.Tests;

/// <summary>
/// How fresh the index stays while connected (docs/object-search.md, Freshness), offline: which scripts may change objects
/// (<see cref="TsqlChanges"/>); SQL Server stale marks, kept only for databases the index holds or listed; check on use at each
/// provider's threshold, on the checks' clock (<see cref="ObjectSearchService.UtcNow"/>), never twice for one age; the status's
/// freshness fields, in invariant UTC; the check arguments' validation; a BigQuery check of due datasets that re-lists them and gets
/// nothing; details read anyway (bigquery.properties) replacing what the index holds, and saved; and the background re-read on the
/// reload fakes, which waits until details are due, gets one object at a time, rewrites only what changed, yields to a build, and
/// ends with its connection. Each wait is on a condition, never a fixed sleep.
/// </summary>
internal static class FreshnessChecks
{
    public static async Task RunAsync(Action<bool, string> check)
    {
        Scripts(check);
        ScriptMarks(check);
        SqlMarks(check);
        Skips(check);
        CaptureHook(check);
        SqlDue(check);
        ServerDue(check);
        await Registered(check);
        await Refreshes(check);
        await Arguments(check);
        await BigQueryDue(check);
        await BigQueryMarks(check);
        await BigQueryRetry(check);
        await BigQueryRetryWhileBuilding(check);
        await ActionMarks(check);
        await SweepGone(check);
        await SweepGoneRuns(check);
        await SweepResumesAtNext(check);
        await DetailsRead(check);
        await Sweep(check);
        await CutUnitRetryRoomChecksAsync(check);
        await ExcludedDatabasesAsync(check);
        await SqlDuePrioritizationAndCapAsync(check);
    }

    internal sealed class ProfileHost : IObjectSearchHost
    {
        public IReadOnlyList<string> Priority { get; set; } = [];
        public ServerProfile Profile(string connectionId) => new(17, null, 3, null, false, true, true, 16);
        public Microsoft.Data.SqlClient.SqlConnection Connection(string connectionId, string? database) => throw new NotSupportedException();
        public Task OpenAsync(Microsoft.Data.SqlClient.SqlConnection connection, CancellationToken token) => throw new NotSupportedException();
        public IReadOnlyList<string> PriorityDatabases(string connectionId) => Priority;
    }

    private sealed class Clock(DateTime now)
    {
        public DateTime Now = now;
    }

    private static readonly DateTime Start = new(2026, 11, 26, 8, 0, 0, DateTimeKind.Utc);

    private static DatabaseIndex Read(string database, DateTime? readAt = null) =>
        new(database, ObjectTable.Of([new IndexedObject("table", "tables", "dbo", database + "_orders")]), 0, 0, 0, readAt: readAt ?? Start);

    private static ObjectSearchResult Find(ObjectSearchService search, string connectionId, string text, string? database = null, string? project = null, string? dataset = null, bool bigQuery = false) =>
        search.Search(new ObjectSearchArgs(connectionId, Guid.NewGuid().ToString(), text, In: "names", Database: database, Project: project, Dataset: dataset), CancellationToken.None, bigQuery);

    private static async Task<bool> WaitUntilAsync(Func<bool> condition, int timeoutMs = 15_000)
    {
        if (condition()) return true;
        var deadline = System.Diagnostics.Stopwatch.GetTimestamp() + (long)(timeoutMs * (System.Diagnostics.Stopwatch.Frequency / 1000.0));
        await Task.Yield();
        while (!condition())
        {
            if (System.Diagnostics.Stopwatch.GetTimestamp() >= deadline) return condition();
            await Task.Delay(5);
        }
        return true;
    }

    // ---- Which scripts may change objects ----

    private static void Scripts(Action<bool, string> check)
    {
        string[] changes =
        [
            "CREATE TABLE dbo.t (id int)", "alter view v as select 1", "drop procedure p", "EXEC dbo.p", "execute('select 1')", "GRANT SELECT ON t TO u",
            "select 1; commit", "rollback tran", "ENABLE TRIGGER tr ON t", "exec sp_rename 'a', 'b'", "RESTORE DATABASE Sales FROM DISK = N'x.bak'", "DBCC CLONEDATABASE (Sales, SalesClone)", "sp_addextendedproperty 'x'", "select * into dbo.copy from t",
            "select 1 /* outer /* nested */ still a comment */ create table t (id int)", "select '--' as a; drop table t",
        ];
        string[] reads =
        [
            "select * from dbo.orders", "update t set x = 1", "insert into t values (1)", "delete from t", "select * into #t from x", "select 'create table t' as text",
            "-- drop table t\nselect 1", "/* create /* nested */ drop */ select 1", "select [create], \"drop\" from t", "merge into t using s on 1 = 0 when not matched then insert values (1);",
            "declare @t table (id int); insert into @t select 1", "select 1 into @x", "update t set x = 1 output inserted.x into #log", "",
        ];
        check(changes.All(TsqlChanges.MayChangeObjects), "a script with DDL, EXEC, permissions, a commit or rollback, a system procedure or SELECT INTO a table may change objects");
        check(!reads.Any(TsqlChanges.MayChangeObjects), "one that only reads or writes rows (keywords in strings, quoted names and nested comments aside) does not");
        check(TsqlChanges.MayChangeObjects(new string(' ', TsqlChanges.MostChars + 1)), "a script too long to scan is taken to change objects");
    }

    /// <summary>Where a script's changes are marked (<see cref="TsqlChanges.Marks"/>): "(server)" is the server's own objects.</summary>
    private static void ScriptMarks(Action<bool, string> check)
    {
        static string Of(ScriptMarks? marks) => marks is null ? "none"
            : string.Join(",", marks.Databases.Select(mark => mark ?? "(server)").Concat(marks.Everywhere ? ["*"] : []).Order(StringComparer.Ordinal));
        void Expect(string sql, string expected, string name, string? started = "Sales", string? ended = "Sales")
        {
            var got = Of(TsqlChanges.Marks(sql, started, ended));
            var want = expected == "none" ? "none" : string.Join(",", expected.Split('|').Order(StringComparer.Ordinal));
            check(got == want, "a script's marks: " + name + " (" + got + ")");
        }
        Expect("USE Ops; SELECT 1;", "none", "a USE alone marks nothing", ended: "Ops");
        Expect("CREATE TABLE t (id int)", "Sales", "DDL marks the database it ran in");
        Expect("USE Ops; CREATE TABLE t (id int); USE Sales;", "Ops", "DDL after an intermediate USE marks that database, not the start or end one");
        Expect("USE Ops; CREATE TABLE t (id int)", "Ops", "DDL after a USE marks the database the script ended in", ended: "Ops");
        Expect("USE Ops; CREATE TABLE t (id int)", "Ops|Sales", "a session that ended elsewhere than the scan followed it (a batch stopped before the USE ran) marks where it ended too");
        Expect("CREATE TABLE Ops.dbo.t (id int)", "Ops|Sales", "a three-part name in DDL marks its database");
        Expect("DROP TABLE Ops..t", "Ops|Sales", "OtherDb..Obj names a database");
        Expect("CREATE TABLE ops . dbo . t (id int)", "Sales|ops", "a three-part name with spaces round its dots, spelled as the script spells it");
        Expect("SELECT * FROM Ops.dbo.t; DROP TABLE x", "Sales", "a three-part name in a statement that only reads marks nothing");
        Expect("DROP TABLE Lnk.Ops.dbo.t", "Sales", "a four-part name's parts are a linked server's, never a database here");
        Expect("SELECT * INTO Ops.dbo.copy FROM t", "Ops|Sales", "SELECT INTO a three-part table marks its database");
        Expect("INSERT INTO Ops.dbo.t VALUES (1)", "none", "INSERT INTO a three-part table changes rows only");
        Expect("EXEC Ops.dbo.sp_rename 'a', 'b'", "Ops|Sales", "a procedure call in another database marks it");
        Expect("Ops.dbo.sp_rename 'a', 'b'", "Ops|Sales", "a bare procedure call in another database marks it");
        Expect("EXEC @rc = Ops.dbo.p", "Ops|Sales", "a procedure call with a return status marks its database");
        Expect("EXEC Ops.sys.sp_addextendedproperty N'x', N'y'", "Ops|Sales", "an extended property set in another database marks it");
        Expect("USE Ops; EXEC sp_updateextendedproperty N'x', N'y'; EXEC sp_dropextendedproperty N'x'", "Ops", "an extended-property procedure after a USE marks that database", ended: "Ops");
        Expect("EXEC Ops.sys.sp_executesql N'SELECT 1'", "Ops|Sales", "dynamic SQL in another database marks it whatever its text");
        Expect("EXEC Ops..sp_executesql N'SELECT 1'", "Ops|Sales", "OtherDb..sp_executesql likewise");
        Expect("CREATE DATABASE NewDb", "(server)|NewDb|Sales", "CREATE DATABASE marks the database and the server's own objects (so the check lists again)");
        Expect("DROP DATABASE IF EXISTS Ops, [Old.Db]", "(server)|Old.Db|Ops|Sales", "DROP DATABASE marks each database it names");
        Expect("ALTER DATABASE CURRENT SET RECOVERY SIMPLE", "(server)|Sales", "ALTER DATABASE CURRENT marks the current database");
        Expect("ALTER DATABASE Ops MODIFY NAME = Ops2", "(server)|Ops|Sales", "ALTER DATABASE marks the database and the server's own objects");
        Expect("RESTORE DATABASE Ops FROM DISK = N'x.bak'", "(server)|Ops|Sales", "RESTORE DATABASE marks the database restored");
        Expect("CREATE DATABASE SCOPED CREDENTIAL c WITH IDENTITY = 'x'", "Sales", "a database-scoped object is the current database's, not database DDL");
        Expect("CREATE LOGIN app WITH PASSWORD = 'x'", "(server)|Sales", "a login is the server's own object");
        Expect("ALTER SERVER ROLE sysadmin ADD MEMBER app", "(server)|Sales", "a server role is the server's own object");
        Expect("CREATE ENDPOINT e STATE = STARTED AS TCP (LISTENER_PORT = 4022) FOR SERVICE_BROKER (AUTHENTICATION = WINDOWS)", "(server)|Sales", "an endpoint is the server's own object");
        Expect("CREATE TRIGGER tr ON ALL SERVER FOR LOGON AS SELECT 1", "(server)|Sales", "a server trigger is the server's own object");
        Expect("DISABLE TRIGGER tr ON ALL SERVER", "(server)|Sales", "disabling a server trigger marks the server's own objects");
        Expect("EXEC sp_addlinkedserver N'Lnk'", "(server)|Sales", "a linked server is the server's own object");
        Expect("EXEC msdb.dbo.sp_add_job @job_name = N'j'", "(server)|Sales|msdb", "an Agent procedure marks Agent (read with the server's own objects)");
        Expect("CREATE TABLE [My.Db].dbo.t (id int)", "My.Db|Sales", "a dot inside brackets is part of the name");
        Expect("CREATE TABLE [a]]b].dbo.t (id int)", "Sales|a]b", "]] inside brackets is one ]");
        Expect("CREATE TABLE \"q\"\"x\".dbo.t (id int)", "Sales|q\"x", "\"\" inside quotes is one \"");
        Expect("USE [My.Db]; CREATE TABLE t (id int)", "My.Db", "USE of a bracketed name with a dot", ended: "My.Db");
        Expect("/* USE Ops; CREATE TABLE Ops.dbo.t */ CREATE TABLE t (id int)", "Sales", "a commented-out USE and name are not read");
        Expect("SELECT 'USE Ops; Ops.dbo.t'; CREATE TABLE t (id int)", "Sales", "a USE and a name in a string are not read");
        Expect("-- CREATE TABLE Ops.dbo.t\nSELECT 1", "none", "a commented-out DDL marks nothing");
        Expect("SELECT 1 OPTION (USE HINT ('DISABLE_OPTIMIZED_NESTED_LOOP')); CREATE TABLE t (id int)", "Sales", "USE HINT is a query hint, not a USE");
        Expect("DROP TABLE t; SELECT * FROM Ops.dbo.x", "Sales", "a semicolon ends the statement that changes objects");
        Expect("CREATE TABLE t (id int)\nGO\nSELECT * FROM Ops.dbo.x", "Sales", "GO ends it too");
        Expect("CREATE TABLE t (id int)", "Sales", "a script that began somewhere unknown marks where it ended", started: null);
        Expect("EXEC sp_rename N'Ops', N'Ops2', N'DATABASE'", "(server)|Sales", "sp_rename of a database marks the server's own objects");
        Expect("EXEC sp_rename @objname = N'dbo.t', @newname = N'u', @objtype = 'OBJECT'", "Sales", "sp_rename of an object does not");
        Expect("SELECT 1DROP TABLE t", "Sales", "a keyword right after a number is still read");
        Expect("SELECT 0x1F, 1.5e+3, 2. FROM t", "none", "numbers, binary and exponents are not words");
        Expect("EXEC [sp_addlinkedserver] N'Lnk'", "(server)|Sales", "a bracketed bare server procedure marks the server's own objects");
        Expect("DROP DATABASE Audit", "(server)|Audit|Sales", "a database named Audit is a database");
        Expect("CREATE DATABASE AUDIT SPECIFICATION s FOR SERVER AUDIT a", "Sales", "DATABASE AUDIT SPECIFICATION is the current database's object");
        Expect("CREATE DATABASE ENCRYPTION KEY WITH ALGORITHM = AES_256 ENCRYPTION BY SERVER CERTIFICATE c", "Sales", "DATABASE ENCRYPTION KEY likewise");
        Expect("ALTER DATABASE SCOPED CONFIGURATION SET MAXDOP = 1", "Sales", "DATABASE SCOPED CONFIGURATION likewise");
        Expect("DECLARE @db sysname = N'Ops'; RESTORE DATABASE @db FROM DISK = N'x.bak' WITH REPLACE", "(server)|*|Sales", "RESTORE DATABASE @name marks every database");
        Expect("EXEC sp_attach_db N'Ops', N'x.mdf'", "(server)|*|Sales", "attaching a database marks every database (it may be listed under that name already)");
        Expect("RESTORE LOG Ops FROM DISK = N'x.trn'", "(server)|Ops|Sales", "RESTORE LOG marks the database");
        Expect("DBCC CLONEDATABASE (Sales, Sales_c)", "(server)|Sales", "DBCC CLONEDATABASE marks the server's own objects");
        Expect("SELECT 1 OPTION (USE PLAN N'<x/>'); CREATE TABLE t (id int)", "Sales", "USE PLAN is a query hint, not a USE");
        Expect("CREATE CREDENTIAL c WITH IDENTITY = 'x'", "(server)|Sales", "a credential is the server's own object");
        Expect("CREATE SERVER AUDIT a TO APPLICATION_LOG", "(server)|Sales", "a server audit is the server's own object");
        Expect("USE OPS; CREATE TABLE t (id int)", "OPS", "an end database spelled otherwise than the USE is the same database", ended: "Ops");
        Expect("USE Ops\nGO\nCREATE TABLE t (id int)\nGO\nUSE Sales", "Ops|Sales", "DDL in a batch after the USE's marks where the script was before it too (a failed USE ends only its batch)");
        Expect("DROP TABLE go, Ops.dbo.t", "Ops|Sales", "a table named go mid-line is no batch separator");
        Expect("CREATE TABLE t (id int)\n  go 2 -- twice\nSELECT * FROM Ops.dbo.x", "Sales", "GO with a count and a comment on its own line is one");
        Expect("IF DB_ID('A') IS NOT NULL USE A ELSE USE B\nCREATE TABLE dbo.t (i int)\nGO\nUSE C\nCREATE TABLE dbo.u (i int)", "A|B|C|Sales",
            "DDL after a USE control flow chose marks each database it may have chosen, and where the script was before", ended: "C");
        Expect("IF @x = 1 USE Ops;\nCREATE TABLE dbo.t (id int);\nUSE Reports", "Ops|Sales", "a USE an IF may skip leaves where the script was a candidate", ended: "Reports");
        Expect("IF DB_ID('A') IS NOT NULL USE A ELSE USE B\nGO\nCREATE TABLE dbo.t (i int)\nGO\nUSE Sales", "A|B|Sales", "a USE control flow chose outlasts GO");
        Expect("BEGIN TRAN; USE Ops; CREATE TABLE t (id int)", "Ops", "BEGIN TRAN is no control flow", ended: "Ops");
        Expect("BEGIN TRANSACTION; BEGIN DISTRIBUTED TRANSACTION; USE Ops; CREATE TABLE t (id int)", "Ops", "BEGIN TRANSACTION and BEGIN DISTRIBUTED TRANSACTION neither", ended: "Ops");
        Expect("BEGIN TRY SELECT 1/0; USE Ops END TRY BEGIN CATCH END CATCH; CREATE TABLE t (id int); USE Ops", "Ops|Sales", "a TRY block that may skip a USE is control flow", ended: "Ops");
        Expect("BEGIN USE Ops END; CREATE TABLE t (id int); USE Ops", "Ops|Sales", "a plain BEGIN block is control flow", ended: "Ops");
        Expect("SET NOEXEC ON; USE Ops; SET NOEXEC OFF; CREATE TABLE t (id int); USE Ops", "Ops|Sales", "a USE under SET NOEXEC may not run", ended: "Ops");
        Expect("SET PARSEONLY ON; USE Ops; SET PARSEONLY OFF; CREATE TABLE t (id int); USE Ops", "Ops|Sales", "SET PARSEONLY too", ended: "Ops");
        Expect("SET NOCOUNT ON; USE Ops; CREATE TABLE t (id int)", "Ops", "another SET option is no control flow", ended: "Ops");
        Expect("SELECT 1\nGO /* deploy\n*/ Ops.dbo.usp_deploy", "Ops|Sales", "GO with a block comment running on to a later line still ends the batch");
        Expect("CREATE TABLE dbo.t (x int)\nUSE Ops\nGO 2 /* again\n*/ SELECT 1", "Sales|Ops", "GO 2 with a block comment running on still repeats", ended: "Ops");
        Expect("GOTO deploy; USE Ops; deploy: CREATE TABLE dbo.t (id int); USE Ops", "Ops|Sales", "GOTO is control flow that may skip a USE", ended: "Ops");
        Expect("USE Ops\nGO\nUSE Reports\nGO\nCREATE TABLE t (id int)\nGO\nUSE Archive", "Ops|Reports|Sales", "two USEs in separate batches that may both have failed keep where the script began", ended: "Archive");
        Expect("USE\nGO\nCREATE TABLE t (a int)\nGO\nUSE Ops", "Sales", "a USE with no name before a GO line leaves the GO a separator", ended: "Ops");
        Expect("CREATE TABLE dbo.t (x int)\nUSE B\nGO 2", "B|Sales", "a repeated batch's USE after DDL is where its next pass runs it", ended: "B");
        Expect("CREATE TABLE dbo.t (x int)\nGO 1\nUSE Ops\nSELECT 1", "Sales", "GO 1 runs its batch once", ended: "Ops");
        Expect("WHILE @i < 2 BEGIN CREATE TABLE t (i int); USE B; SET @i += 1 END", "B|Sales", "a loop's USE after DDL likewise", ended: "B");
        Expect("USE A\nGO\nIF DB_NAME() = N'x' USE B\nCREATE TABLE t (i int)\nGO\nUSE Reports", "A|B|Sales", "a USE IF may skip after an earlier batch's USE keeps every database the script was in", ended: "Reports");
        Expect("RETURN; USE Ops; CREATE TABLE t (id int)", "Ops|Sales", "RETURN is control flow that may skip a USE", ended: "Ops");
        Expect("DROP DATABASE\nGO\nCREATE TABLE t (a int)\nGO\nUSE Ops", "(server)|Sales", "a DATABASE with no name before a GO line marks no database GO, and leaves the GO a separator", ended: "Ops");
        Expect("[sp_addlinkedserver] N'Lnk'","(server)|Sales", "a bracketed server procedure first in a batch marks the server's own objects");
        Expect("CREATE CRYPTOGRAPHIC PROVIDER p FROM FILE = 'x.dll'", "(server)|Sales", "a cryptographic provider is the server's own object");
        Expect("ALTER AVAILABILITY GROUP ag ADD DATABASE Ops", "(server)|Sales", "an availability group is the server's own object");
        Expect("DROP TRIGGER tr ON ALL SERVER", "(server)|Sales", "dropping a server trigger marks the server's own objects");
        Expect("PRINT 'start'\nGO /* deploy */\nOps.dbo.usp_deploy", "Ops|Sales", "GO beside a block comment separates batches");
        Expect("PRINT 'x' /* a\n b */ GO\nOps.dbo.usp_deploy", "Ops|Sales", "GO after a block comment that ends on its line separates batches");
        Expect("Ops.dbo.usp_deploy @x = 1", "Ops|Sales", "a procedure named first in a batch runs as EXEC would, and marks its database");
        Expect("SELECT 1\nGO\n[usp_deploy]", "Sales", "a bracketed procedure first in a later batch likewise");
        Expect("CREATE TABLE t (id int); USE Ops", "Ops", "DDL in a script that began somewhere unknown marks where it ended", started: null, ended: "Ops");
        Expect(new string(' ', TsqlChanges.MostChars + 1), "(server)|Ops|Sales", "a script too long to scan marks where it began and ended, and the server's own objects", ended: "Ops");
    }

    // ---- SQL Server stale marks ----

    private static void SqlMarks(Action<bool, string> check)
    {
        using var search = new ObjectSearchService(new ProfileHost());
        var id = Guid.NewGuid().ToString();
        search.MarkSqlStale(id, "Sales");
        check(search.IndexOf(id) is null, "DDL on a connection with no index keeps no mark (and makes no index)");
        search.Held(id).Put(Read("Sales"));
        var before = search.IndexStatus(new(id)).Status.StaleMark ?? 0;
        search.MarkSqlStale(id, "Nowhere");
        check(search.SqlStaleOf(id).Count == 0 && (search.IndexStatus(new(id)).Status.StaleMark ?? 0) == before,
            "DDL in a database the index neither holds nor listed keeps no mark, which no check would ever spend");
        search.MarkSqlStale(id, "Sales");
        search.MarkSqlStale(id, null);
        var status = search.IndexStatus(new(id)).Status;
        check(search.SqlStaleOf(id).Order(StringComparer.Ordinal).SequenceEqual([ObjectSearchService.ServerScope, "Sales"]) && status.StaleMark == before + 2 && status.Stale == 1,
            "DDL in a held database, and on the server's own objects, each make a mark the status names; the line counts only the database");
        search.MarkSqlStale(id, "Sales");
        check(search.SqlStaleOf(id).Count == 2 && search.IndexStatus(new(id)).Status is { Stale: 1 } again && again.StaleMark == before + 3,
            "DDL again in a marked database moves its mark on (a check that began before it does not spend it), counted once");

        using var cased = new ObjectSearchService(new ProfileHost());
        var other = Guid.NewGuid().ToString();
        cased.Held(other).Put(Read("Sales"));
        cased.MarkSqlStale(other, "SALES");
        check(cased.SqlStaleOf(other) is ["Sales"], "a name an exact match misses is matched without case, and the held name is marked");
        cased.Held(other).Put(Read("ops"));
        cased.Held(other).Put(Read("Ops"));
        cased.MarkSqlStaleIn(other, ["Ops"]);
        check(cased.SqlStaleOf(other).Order(StringComparer.Ordinal).SequenceEqual(["Ops", "Sales"]), "an exact match marks only that name");
        cased.MarkSqlStaleIn(other, ["OPS", "Nowhere"]);
        check(cased.SqlStaleOf(other).Order(StringComparer.Ordinal).SequenceEqual(["Ops", "Sales", "ops"]),
            "a name matched without case marks both names that differ only by case (a case-sensitive server), and one that matches none keeps no mark");
        using var partners = new ObjectSearchService(new ProfileHost());
        var fourth = Guid.NewGuid().ToString();
        partners.Held(fourth).Put(Read("ops"));
        partners.Held(fourth).Put(Read("Ops"));
        partners.MarkSqlStaleIn(fourth, ["OPS"]);
        check(partners.SqlStaleOf(fourth).Order(StringComparer.Ordinal).SequenceEqual(["Ops", "ops"]), "both case partners are marked when neither was before");

        using var listedOnly = new ObjectSearchService(new ProfileHost());
        var third = Guid.NewGuid().ToString();
        listedOnly.Held(third).Put(Read("Sales"));
        listedOnly.CompleteSimulatedListing(third, ["Sales", "Archive"]);
        listedOnly.MarkSqlStale(third, "ARCHIVE");
        check(listedOnly.SqlStaleOf(third) is ["Archive"], "a database listed but not held is matched without case too");
        listedOnly.MarkSqlStaleIn(third, [], everywhere: true);
        check(listedOnly.SqlStaleOf(third).Order(StringComparer.Ordinal).SequenceEqual([ObjectSearchService.ServerScope, "Archive", "Sales"]),
            "a script that changed a database it does not name readably marks every database held or listed, and the server's own objects");

        string[] names = ["Sales", "ops", "Ops", "New"];
        check(ObjectSearchService.CheckList(names, ["SALES", "OPS", "Gone"], name => name == "New").SequenceEqual(["Sales", "ops", "Ops", "New"])
            && ObjectSearchService.CheckList(names, ["Ops"], _ => false).SequenceEqual(["Ops"]),
            "a check reads a target the list names only in another case as each name it matches, an exact target as itself, and each new database");
    }

    /// <summary>K17's capture hook fails the fingerprint only in a backend started with its test hooks, and only when set to 1.</summary>
    private static void CaptureHook(Action<bool, string> check)
    {
        var render = new SqlRender(17, false);
        check(ObjectSearchService.TestFingerprint(hooks: true, "1") is { } failing && failing(render, false) == ObjectSearchService.FailingFingerprint && failing(render, true) == ObjectSearchService.FailingFingerprint
            && ObjectSearchService.FailingFingerprintVariable == "VARIA_TEST_FINGERPRINT_FAILS", "the capture hook swaps in the failing fingerprint when the test hooks are on");
        check(ObjectSearchService.TestFingerprint(hooks: false, "1") is null && ObjectSearchService.TestFingerprint(hooks: true, null) is null
            && ObjectSearchService.TestFingerprint(hooks: true, "0") is null && ObjectSearchService.TestFingerprint(hooks: true, "true") is null,
            "the capture hook stays off without the test hooks, and for any value but 1");
    }

    private static void Skips(Action<bool, string> check)
    {
        var skips = new SkipList(4);
        skips.Add(SkipList.Server, new("", "PERMISSION_DENIED", "denied"));
        skips.Add(SkipList.Server, new("", "CATALOG_ERROR", "list failed"));
        skips.Add(SkipList.Agent, new("", "PERMISSION_DENIED", "agent", Agent: true));
        skips.Add(0, new("Sales", "TIMEOUT", "slow"));
        skips.RemoveFixed(SkipList.Server, skip => skip.Code != "CATALOG_ERROR");
        skips.RemoveFixed(SkipList.Agent);
        skips.RemoveFixed(0);
        check(skips.ToList().Select(skip => skip.Code).SequenceEqual(["CATALOG_ERROR", "TIMEOUT"]),
            "a check replaces the server and Agent skips (never adding to them, so the list stays bounded) and leaves the databases");
    }

    // ---- Check on use ----

    private static void SqlDue(Action<bool, string> check)
    {
        var clock = new Clock(Start);
        using var search = new ObjectSearchService(new ProfileHost()) { UtcNow = () => clock.Now };
        var id = Guid.NewGuid().ToString();
        search.Held(id).Put(Read("Sales"));
        search.Held(id).Put(Read("Ops"));
        var thai = CultureInfo.CurrentCulture;
        CultureInfo.CurrentCulture = new CultureInfo("th-TH");
        try
        {
            var first = Find(search, id, "orders");
            check(first.Total == 2 && search.DueOf(id).Count == 0 && first.Index.Stale is null, "a search starts the clock of reads nothing checked yet, and marks nothing");
            check(first.Index is { ReadAt: "2026-11-26T08:00:00Z", Saved: null, CheckedAt: null, Unverified: null, Checking: null },
                "the status says when the oldest read was made, in invariant UTC whatever the culture, and that it was read rather than saved");
        }
        finally { CultureInfo.CurrentCulture = thai; }
        clock.Now = Start + ObjectSearchService.SqlCheckAfter - TimeSpan.FromMinutes(1);
        check(Find(search, id, "orders").Index.Stale is null && search.DueOf(id).Count == 0, "a read used before its threshold is not due");
        clock.Now = Start + ObjectSearchService.SqlCheckAfter;
        var due = Find(search, id, "orders", database: "Sales");
        check(search.DueOf(id) is ["Sales"] && due.Index.Stale == 1 && due.Index.StaleMark is > 0 && due.Total == 1,
            "a search of one database marks only it due once its threshold has passed, and still answers from what is held");
        var mark = due.Index.StaleMark;
        check(Find(search, id, "orders", database: "Sales").Index.StaleMark == mark, "a due database is not marked again by the next search (one check is asked per mark)");
        check(Find(search, id, "orders").Index is { Stale: 2 } all && all.StaleMark == mark + 1, "a search of every database marks the others due too");
        // No check came (or it failed): once the threshold has passed again, the next search renumbers the marks, so one is asked again.
        var waiting = Find(search, id, "orders").Index.StaleMark;
        clock.Now += ObjectSearchService.SqlCheckAfter;
        check(Find(search, id, "orders").Index is { Stale: 2 } again && again.StaleMark > waiting && Find(search, id, "orders").Index.StaleMark == again.StaleMark,
            "a due database whose check never passed is asked again once its threshold passes again, once");
        search.MarkSqlStale(id, "Ops");
        check(search.DueOf(id) is ["Sales"] && Find(search, id, "orders").Index.Stale == 2, "DDL in a due database replaces its due mark: it is counted once");
        var ddl = Find(search, id, "orders").Index.StaleMark;
        clock.Now += ObjectSearchService.SqlCheckAfter - TimeSpan.FromMinutes(1);
        var soon = Find(search, id, "orders").Index.StaleMark;
        clock.Now += TimeSpan.FromMinutes(1);
        check(soon == ddl && Find(search, id, "orders").Index.StaleMark > ddl, "a DDL mark whose check failed is asked again a threshold after it was made, not before");
    }

    private static void ServerDue(Action<bool, string> check)
    {
        var clock = new Clock(Start);
        using var search = new ObjectSearchService(new ProfileHost()) { UtcNow = () => clock.Now };
        var id = Guid.NewGuid().ToString();
        search.Held(id).Put(Read("Sales"));
        search.Held(id).PutServer(new DatabaseIndex("", ObjectTable.Of([new IndexedObject("login", "logins", "", "app_login")]), 0, 0, 0, readAt: Start));
        Find(search, id, "orders");
        clock.Now += ObjectSearchService.SqlCheckAfter;
        Find(search, id, "orders", database: "Sales");
        check(search.DueOf(id) is ["Sales"], "a search of one database leaves the server's own objects alone");
        var all = Find(search, id, "orders");
        check(search.DueOf(id).Order(StringComparer.Ordinal).SequenceEqual([ObjectSearchService.ServerScope, "Sales"]) && all.Index.Stale == 1,
            "a search of every database marks the server's own objects due too (checked with the databases, not counted as one)");
    }

    private static async Task Arguments(Action<bool, string> check)
    {
        using var search = new ObjectSearchService(new ProfileHost());
        var id = Guid.NewGuid().ToString();
        async Task<string?> Code(ObjectIndexArgs args)
        {
            try { await search.IndexAsync(args, CancellationToken.None); return null; }
            catch (RequestException error) { return error.Code; }
        }
        var request = Guid.NewGuid().ToString();
        check(await Code(new(id, request, Database: "Sales")) == "INVALID_PARAMS" && await Code(new(id, request, CheckAll: true)) == "INVALID_PARAMS"
            && await Code(new(id, request, Stale: true, Database: "Sales", CheckAll: true)) == "INVALID_PARAMS" && await Code(new(id, request, Stale: true, CheckAll: false)) == "INVALID_PARAMS"
            && await Code(new(id, request, Stale: true, Database: new string('x', 129))) == "INVALID_PARAMS",
            "a check's database or checkAll needs stale, not both, and a database name within an identifier's length");
        check(await search.IndexAsync(new(id, request, Stale: true, Database: "Sales"), CancellationToken.None) is { Status.State: "none" or "ready" },
            "a check of a connection with no index answers its status and connects to nothing");
    }

    /// <summary>A host whose connections open only when released, then fail: a check waits in its database list.</summary>
    private sealed class GatedHost : IObjectSearchHost
    {
        public readonly TaskCompletionSource Entered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly TaskCompletionSource Release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public ServerProfile Profile(string connectionId) => new(17, null, 3, null, false, true, true, 16);
        public Microsoft.Data.SqlClient.SqlConnection Connection(string connectionId, string? database) => new();
        public async Task OpenAsync(Microsoft.Data.SqlClient.SqlConnection connection, CancellationToken token)
        {
            Entered.TrySetResult();
            await Release.Task.WaitAsync(token);
            throw new InvalidOperationException("No server in the offline checks.");
        }
    }

    /// <summary>A host that records which index pools a check clears, and whose connections then fail to open.</summary>
    private sealed class ClearingHost(int edition) : IObjectSearchHost
    {
        public readonly List<string> Cleared = [];
        public ServerProfile Profile(string connectionId) => new(17, null, edition, null, false, true, true, 16);
        public Microsoft.Data.SqlClient.SqlConnection Connection(string connectionId, string? database) => new();
        public Task OpenAsync(Microsoft.Data.SqlClient.SqlConnection connection, CancellationToken token) => throw new InvalidOperationException("No server in the offline checks.");
        public object? Gate { get; init; }
        public int Unlocked;
        public void ClearSearchPools(string connectionId, string? database)
        {
            if (Gate is not null && !Monitor.IsEntered(Gate)) Interlocked.Increment(ref Unlocked);
            lock (Cleared) Cleared.Add(database ?? "*");
        }
    }

    /// <summary>An explicit refresh (a database's, or the whole connection's) clears the index's pools before it reads, so its
    /// sessions sign in again with the login's token as it is now; a check of what was marked stale alone does not.</summary>
    private static async Task Refreshes(Action<bool, string> check)
    {
        async Task<List<string>> Cleared(int edition, ObjectIndexArgs args, bool mark = false, bool held = true)
        {
            var host = new ClearingHost(edition);
            using var search = new ObjectSearchService(host);
            if (held) search.Held(args.ConnectionId).Put(Read("Sales"));
            if (mark) search.MarkSqlStale(args.ConnectionId, "Sales");
            try { await search.IndexAsync(args, CancellationToken.None); }
            catch (InvalidOperationException) { }
            return host.Cleared;
        }
        var id = Guid.NewGuid().ToString();
        var one = await Cleared(3, new(id, Guid.NewGuid().ToString(), Stale: true, Database: "Sales"));
        var all = await Cleared(3, new(id, Guid.NewGuid().ToString(), Stale: true, CheckAll: true));
        var cloud = await Cleared(5, new(id, Guid.NewGuid().ToString(), Stale: true, Database: "Sales"));
        var cloudAll = await Cleared(5, new(id, Guid.NewGuid().ToString(), Stale: true, CheckAll: true));
        var marked = await Cleared(3, new(id, Guid.NewGuid().ToString(), Stale: true), mark: true);
        check(one is ["*"] && all is ["*"] && cloud is ["Sales"] && cloudAll is ["*"] && marked.Count == 0,
            "an explicit refresh clears the index's pools first (on Azure SQL Database only the refreshed database's), and a check of marks alone clears none ("
            + string.Join(",", one) + "; " + string.Join(",", all) + "; " + string.Join(",", cloud) + "; " + string.Join(",", cloudAll) + "; " + string.Join(",", marked) + ")");
        // A refresh that finds nothing to check (or a full build running) still clears, so the build that reads next signs in again.
        var early = await Cleared(3, new(id, Guid.NewGuid().ToString(), Stale: true, Database: "Sales"), held: false);
        check(early is ["*"], "a refresh that answers early still clears the index's pools (" + string.Join(",", early) + ")");
        // A full build (Rebuild Search Index) signs in again too, on Azure SQL Database every database's pool.
        var rebuild = await Cleared(3, new(id, Guid.NewGuid().ToString()));
        var cloudRebuild = await Cleared(5, new(id, Guid.NewGuid().ToString()));
        check(rebuild is ["*"] && cloudRebuild is ["*"], "a full build clears the index's pools before it reads (" + string.Join(",", rebuild) + "; " + string.Join(",", cloudRebuild) + ")");
        // Ctrl+Shift+R: with nothing built yet it builds the index, else checks the query's database (or every one), each on
        // sessions that sign in again.
        async Task<List<string>> Language(bool built, string? database, bool named)
        {
            var host = new ClearingHost(3);
            using var search = new ObjectSearchService(host);
            if (built) search.Held(id).Put(Read("Sales"));
            try { await search.RefreshForLanguageAsync(id, database, named, CancellationToken.None); }
            catch (Exception error) when (error is InvalidOperationException or RequestException) { }
            return host.Cleared;
        }
        var firstBuild = await Language(false, "Sales", true);
        var ofDatabase = await Language(true, "Sales", true);
        var ofAll = await Language(true, null, false);
        check(firstBuild is ["*"] && ofDatabase is ["*"] && ofAll is ["*"],
            "Ctrl+Shift+R clears the index's pools before it reads: its first build, a database's check and every database's ("
            + string.Join(",", firstBuild) + "; " + string.Join(",", ofDatabase) + "; " + string.Join(",", ofAll) + ")");
        // A permissions change clears a server's shared pool once per build or check, and only once its clear has returned; a
        // database's own pool (Azure SQL Database) each time, and a clear outside any build always.
        var once = new ClearingHost(3);
        var cleared = new ObjectSearchService.PoolClears();
        object build = new(), next = new(), perDatabase = new(), refreshed = new();
        foreach (var database in new string?[] { null, null, null }) ObjectSearchService.ClearOnce(once, id, cleared, build, database);
        var shared = once.Cleared.Count;
        ObjectSearchService.ClearOnce(once, id, cleared, next, null);
        var again = once.Cleared.Count;
        foreach (var database in new[] { "A", "B", "A" }) ObjectSearchService.ClearOnce(once, id, cleared, perDatabase, database);
        ObjectSearchService.ClearOnce(once, id, cleared, null, null);
        ObjectSearchService.ClearOnce(once, id, cleared, null, null);
        // What a build or refresh cleared itself is not cleared again: every pool, or (Azure SQL Database) the refreshed database's.
        cleared.Cleared(refreshed, "C");
        foreach (var database in new[] { "C", "D" }) ObjectSearchService.ClearOnce(once, id, cleared, refreshed, database);
        cleared.Cleared(next, null);
        foreach (var database in new string?[] { "A", null }) ObjectSearchService.ClearOnce(once, id, cleared, next, database);
        // Databases that find the change at the same moment still clear the shared pool once.
        // Each clear runs under the pool record's lock (what makes racing databases clear once).
        var raced = new ObjectSearchService.PoolClears();
        var racing = new ClearingHost(3) { Gate = raced };
        var racer = new object();
        await Task.WhenAll(Enumerable.Range(0, 16).Select(_ => Task.Run(() => ObjectSearchService.ClearOnce(racing, id, raced, racer, null))));
        check(racing.Cleared is ["*"] && racing.Unlocked == 0, "databases that find a permissions change at once clear the shared pool once, under its lock ("
            + racing.Cleared.Count + ", " + racing.Unlocked + " unlocked)");
        check(shared == 1 && again == 2 && once.Cleared is ["*", "*", "A", "B", "*", "*", "D"],
            "a permissions change clears each of a server's index pools once per build or check, not one the build or refresh cleared itself, and any clear outside a build ("
            + string.Join(",", once.Cleared) + ")");
        // The real filter: only the index's own program name, exactly, and with a database only that database's pool. A connection
        // whose own program name already ends in the index's suffix keeps its base and query pools.
        string Pooled(string application, string suffix, string database) => "Data Source=s;Initial Catalog=" + database + ";Application Name=" + Varia.Backend.Activity.ActivityCatalog.ProgramName(application, suffix);
        const string app = "Varia SQL Manager";
        var search = SqlService.OwnSuffixes.Single(suffix => SqlService.IsSearchPool(Pooled(app, suffix, "Sales"), app, null));
        const string named = "Reports - Object Search";
        check(search == " - Object Search" && SqlService.IsSearchPool(Pooled(app, search, "Sales"), app, "sales") && !SqlService.IsSearchPool(Pooled(app, search, "Sales"), app, "Other")
            && SqlService.OwnSuffixes.Where(suffix => suffix != search).All(suffix => !SqlService.IsSearchPool(Pooled(app, suffix, "Sales"), app, "Sales"))
            && !SqlService.IsSearchPool("Data Source=s;Initial Catalog=Sales;Application Name=" + named, named, null) && SqlService.IsSearchPool(Pooled(named, search, "Sales"), named, null),
            "a refresh clears only the index's own pools: no Object Explorer, Scripting, base or query pool (even one whose program name ends as the index's does), and on Azure SQL Database only the refreshed database's");
    }

    private static async Task Registered(Action<bool, string> check)
    {
        var host = new GatedHost();
        using var search = new ObjectSearchService(host);
        var id = Guid.NewGuid().ToString();
        search.Held(id).Put(Read("Sales"));
        search.MarkSqlStale(id, "Sales");
        var request = Guid.NewGuid().ToString();
        var first = search.IndexAsync(new(id, request, Stale: true), CancellationToken.None);
        await host.Entered.Task.WaitAsync(TimeSpan.FromSeconds(15));
        string? code = null;
        try { await search.IndexAsync(new(id, request, Stale: true), CancellationToken.None); }
        catch (RequestException error) { code = error.Code; }
        host.Release.SetResult();
        try { await first; } catch (InvalidOperationException) { }
        var after = search.IndexStatus(new(id)).Status;
        check(code == "DUPLICATE_REQUEST" && after.Checking is null && after.State != "building",
            "a check the request registry refuses leaves the running check, and the state, as they were (" + code + ", " + after.State + ")");
    }

    // ---- BigQuery: due datasets, details read anyway, the background re-read ----

    private static async Task BigQueryDue(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        var clock = new Clock(DateTime.UtcNow);
        using var search = Session(folder);
        search.UtcNow = () => clock.Now;
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        var built = clock.Now;
        var status = search.IndexStatus(new(id), bigQuery: true).Status;
        check(status is { Stale: null, Saved: null, Unverified: null } && status.CheckedAt == built.ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture),
            "a built BigQuery index says every dataset was checked when its build listed it");
        clock.Now = built + ObjectSearchService.BigQueryCheckAfter - TimeSpan.FromMinutes(1);
        check(Hits(search, id, "orders") >= 1 && search.DueOf(id).Count == 0, "a dataset used before an hour has passed is not due");
        clock.Now = built + ObjectSearchService.BigQueryCheckAfter;
        var narrowed = Find(search, id, "orders", project: Billing, dataset: "sales", bigQuery: true);
        check(search.DueOf(id) is [var key] && key == Billing + "\u0001sales" && narrowed.Index.Stale == 1, "a search narrowed to one dataset marks only it due");
        Hits(search, id, "orders");
        check(search.DueOf(id).Count == 4 && search.IndexStatus(new(id), bigQuery: true).Status.Stale == 4, "a search of every dataset marks each one due");
        source.Reset();
        clock.Now += TimeSpan.FromMinutes(1);
        var checkedStatus = (await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None)).Status;
        check(source.ObjectCalls == 4 && source.TableCalls == 0 && source.RoutineCalls == 0, "a check of due, unchanged datasets re-lists each and gets no object's details");
        check(search.DueOf(id).Count == 0 && checkedStatus is { Stale: null, Checking: null } && checkedStatus.CheckedAt == clock.Now.ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture),
            "once checked, nothing is due and the status says when it was checked");

        // A dataset dropped outside Varia: the check finds it gone, and its due mark goes with it.
        source.Projects["proj-b"].TryRemove("ds2", out _);
        clock.Now += ObjectSearchService.BigQueryCheckAfter;
        Hits(search, id, "orders");
        check(search.DueOf(id).Count == 4, "an hour on, every dataset is due again");
        var afterGone = (await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None)).Status;
        check(search.DueOf(id).Count == 0 && afterGone.Stale is null && Hits(search, id, "t3") == 0, "a due dataset found gone leaves the index and its mark, so nothing stays may have changed");
        async Task<string?> Refused(ObjectIndexArgs args)
        {
            try { await search.IndexBigQueryAsync(args, source, CancellationToken.None); return null; }
            catch (RequestException error) { return error.Code; }
        }
        check(await Refused(new(id, Guid.NewGuid().ToString(), Stale: true, Database: "sales")) == "INVALID_PARAMS" && await Refused(new(id, Guid.NewGuid().ToString(), Stale: true, CheckAll: true)) == "INVALID_PARAMS",
            "BigQuery refuses SQL Server's database and checkAll");
    }

    /// <summary>K1: a BigQuery dataset is counted once however it is marked (due by age, DDL on it, DDL on its project), and a
    /// project marked whole counts once and covers its datasets.</summary>
    private static async Task BigQueryMarks(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        var clock = new Clock(DateTime.UtcNow);
        using var search = Session(folder);
        search.UtcNow = () => clock.Now;
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        int? Stale() => search.IndexStatus(new(id), bigQuery: true).Status.Stale;
        clock.Now += ObjectSearchService.BigQueryCheckAfter;
        Hits(search, id, "orders");
        check(search.DueOf(id).Count == 4 && Stale() == 4, "an hour on, a search of every dataset finds the four due");
        search.MarkStale(id, Billing, "sales");
        check(!search.DueOf(id).Contains(Billing + "\u0001sales") && search.StaleOf(id).Contains((Billing, "sales")) && Stale() == 4,
            "DDL on a due dataset makes it marked rather than due: it is counted once");
        search.MarkStaleIfTracked(id, Billing, Billing, "ops");
        check(!search.DueOf(id).Contains(Billing + "\u0001ops") && Stale() == 4, "DDL from a query tab on a tracked project's due dataset too");
        search.MarkStale(id, "proj-b", "ds1");
        check(Stale() == 4, "DDL on a third due dataset is still one dataset each");
        search.MarkProjectStale(id, "proj-b");
        check(search.DueOf(id).Count == 0 && search.StaleProjectsOf(id).Contains("proj-b") && Stale() == 3,
            "a project marked whole counts once, covering its marked and due datasets: the two billing datasets and the project");
        // The stale-only build lists proj-b again (its mark spreads to each dataset) and reads every marked dataset whole; ds1's
        // listing fails, so it stays marked, and only once.
        source.FailObjects = (project, dataset) => project == "proj-b" && dataset == "ds1" ? new RequestException("QUOTA", "Quota exceeded.") : null;
        clock.Now += TimeSpan.FromMinutes(1);
        var after = (await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None)).Status;
        source.FailObjects = null;
        check(search.StaleOf(id).ToList() is [("proj-b", "ds1")] && search.StaleProjectsOf(id).Count == 0 && search.DueOf(id).Count == 0 && after.Stale == 1,
            "a dataset whose read failed after its project's mark spread to it stays marked, not due as well: one may have changed");
        // The spread records each dataset's try itself. A build stopped after it has listed one project marked whole, and before it
        // reads anything, has spread that project's mark to its datasets: the try it recorded starts the threshold again, so a
        // search half a threshold on does not ask ds1 again (its failed read's try alone would by then), and one a threshold on does.
        long? Mark() => search.IndexStatus(new(id), bigQuery: true).Status.StaleMark;
        clock.Now += ObjectSearchService.BigQueryCheckAfter / 2;
        search.MarkProjectStale(id, "proj-b");
        search.MarkProjectStale(id, Billing);
        var listed = new List<string>();
        using (var stop = new CancellationTokenSource())
        {
            source.OnDatasets = (project, _) => { lock (listed) { listed.Add(project); if (listed.Count == 2) stop.Cancel(); } return Task.CompletedTask; };
            try { await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, stop.Token); }
            catch (OperationCanceledException) { }
            catch (RequestException error) when (error.Code == "CANCELLED") { }
            source.OnDatasets = null;
        }
        var first = listed.FirstOrDefault();
        var spread = Mark();
        void Ds1() => Find(search, id, "t1", project: "proj-b", dataset: "ds1", bigQuery: true);
        clock.Now += ObjectSearchService.BigQueryCheckAfter / 2 + TimeSpan.FromMinutes(1);
        Ds1();
        var early = Mark();
        clock.Now += ObjectSearchService.BigQueryCheckAfter / 2;
        Ds1();
        check(first == "proj-b" && search.StaleProjectsOf(id).ToList() is [Billing] && early == spread && Mark() > spread,
            "a dataset a project's mark spread to, by a build stopped before reading it, is asked again a threshold after the spread, not before");
    }

    /// <summary>K3: a BigQuery DDL mark whose read failed is asked again once the threshold has passed since it was tried, as SQL
    /// Server's are, whether or not a read of the dataset is held (one just created is not), and never before.</summary>
    private static async Task BigQueryRetry(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        var clock = new Clock(DateTime.UtcNow);
        using var search = Session(folder);
        search.UtcNow = () => clock.Now;
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        long? Mark() => search.IndexStatus(new(id), bigQuery: true).Status.StaleMark;
        // A dataset created by a query tab's DDL: marked before any read holds it, and its read fails.
        source.Add(Billing, "fresh", new Item("TABLE", "fresh_orders", 1_700_000_000_000));
        search.MarkStaleIfTracked(id, Billing, Billing, "fresh");
        source.FailObjects = (project, dataset) => dataset == "fresh" ? new RequestException("QUOTA", "Quota exceeded.") : null;
        clock.Now += TimeSpan.FromMinutes(1);
        var failed = (await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None)).Status;
        var mark = Mark();
        check(search.StaleOf(id).ToList() is [(Billing, "fresh")] && failed.Stale == 1 && mark is > 0 && Hits(search, id, "fresh_orders") == 0,
            "a just-created dataset whose read failed stays marked, unread");
        // Narrowed to the dataset, so the held datasets falling due by age do not move the newest mark.
        void Fresh() => Find(search, id, "orders", project: Billing, dataset: "fresh", bigQuery: true);
        clock.Now += ObjectSearchService.BigQueryCheckAfter - TimeSpan.FromMinutes(1);
        Fresh();
        check(Mark() == mark, "a search before the threshold has passed since the failed try asks nothing again");
        clock.Now += TimeSpan.FromMinutes(1);
        Fresh();
        var again = Mark();
        Fresh();
        check(again > mark && Mark() == again, "once it has passed, the next search gives the mark a new number (the renderer asks one check), once");
        source.FailObjects = null;
        var read = (await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None)).Status;
        check(search.StaleOf(id).Count == 0 && read.Stale is null && Hits(search, id, "fresh_orders") == 1, "the check it asks reads the new dataset and spends the mark");
        // A project marked whole whose listing fails is asked again the same way.
        source.OnDatasets = (project, _) => project == "proj-b" ? throw new RequestException("QUOTA", "Quota exceeded.") : Task.CompletedTask;
        search.MarkProjectStale(id, "proj-b");
        // The try comes a while after the mark: the retry waits a threshold from the try, not from the mark.
        clock.Now += TimeSpan.FromMinutes(5);
        await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None);
        var projectMark = Mark();
        check(search.StaleProjectsOf(id).Contains("proj-b") && projectMark is > 0, "a project mark whose listing failed stays");
        void ProjectB() => Find(search, id, "orders", project: "proj-b", bigQuery: true);
        clock.Now += ObjectSearchService.BigQueryCheckAfter - TimeSpan.FromMinutes(1);
        ProjectB();
        var early = Mark();
        clock.Now += TimeSpan.FromMinutes(1);
        ProjectB();
        check(early == projectMark && Mark() > projectMark, "and is asked again a threshold after its try, not before");
        source.OnDatasets = null;
    }

    /// <summary>K3: a search while a stale-only build runs gives no mark a new number: the build took the marks it reads at its
    /// start, and a project it has not reached yet would otherwise keep a mark its listing no longer spends.</summary>
    private static async Task BigQueryRetryWhileBuilding(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        var clock = new Clock(DateTime.UtcNow);
        using var search = Session(folder);
        search.UtcNow = () => clock.Now;
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        long? Mark() => search.IndexStatus(new(id), bigQuery: true).Status.StaleMark;
        // Two projects marked whole whose listings failed an hour and more ago.
        source.OnDatasets = (_, _) => throw new RequestException("QUOTA", "Quota exceeded.");
        search.MarkProjectStale(id, Billing);
        search.MarkProjectStale(id, "proj-b");
        await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None);
        clock.Now += ObjectSearchService.BigQueryCheckAfter + TimeSpan.FromMinutes(1);
        // The next stale-only build waits in its first listing; a search meanwhile renumbers nothing.
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        source.OnDatasets = async (_, token) => { entered.TrySetResult(); await release.Task.WaitAsync(token); };
        var before = Mark();
        var running = search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(15));
        Hits(search, id, "orders");
        var during = Mark();
        release.SetResult();
        source.OnDatasets = null;
        var done = (await running).Status;
        check(during == before && search.StaleProjectsOf(id).Count == 0 && done.Stale is null,
            "a search during a stale-only build gives no mark a new number, and the build's listings spend both project marks (" + before + ", " + during + ")");
    }

    /// <summary>K2: each entry point that runs DDL through actions.execute marks what it may have changed: an object action (a
    /// table's rename) its database, Table Designer's save of a table's properties its database and of a new table its database
    /// and the server's objects (it targets the database, as a database's own actions do), a database's own
    /// Properties the server's objects and the database, and an Agent job's action the server's objects. Each request fails (no
    /// connection offline), and still marks: a failure part way may have run DDL.</summary>
    private static async Task ActionMarks(Action<bool, string> check)
    {
        var json = new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web);
        using var sql = new SqlService();
        async Task<List<string>> Marks(ObjectRefDto target, string action)
        {
            var id = Guid.NewGuid().ToString();
            sql.Search.Held(id).Put(Read("Sales"));
            sql.Search.Held(id).Put(Read("Ops"));
            try { await sql.DispatchAsync("actions.execute", System.Text.Json.JsonSerializer.SerializeToElement(new ActionArgs(action, id, Guid.NewGuid().ToString(), target, NewName: "Renamed"), json), json); }
            catch (RequestException) { }
            return [.. sql.Search.SqlStaleOf(id).Order(StringComparer.Ordinal)];
        }
        var table = new ObjectRefDto("table", Database: "Sales", Schema: "dbo", Name: "Orders");
        check(await Marks(table, "rename") is ["Sales"], "an object action (a table's rename) marks the table's database");
        check(await Marks(new("database", Name: "Sales"), "createTable") is [var server, "Sales"] && server == ObjectSearchService.ServerScope,
            "Table Designer's new table marks its database, and the server's objects, as an action on a database does");
        check(await Marks(table, "tableProperties") is ["Sales"], "Table Designer's save of a table's properties marks its database");
        check(await Marks(new("database", Name: "Ops"), "properties") is [var own, "Ops"] && own == ObjectSearchService.ServerScope,
            "a database's Properties marks the server's objects (the list of databases) and the database");
        check(await Marks(new("agentJob", Name: "Nightly"), "delete") is [var agent] && agent == ObjectSearchService.ServerScope,
            "an Agent job's action marks the server's own objects, which hold Agent's");
    }

    private static Table Shaped(params string[] columns) =>
        new() { Type = "TABLE", Schema = new() { Fields = [.. columns.Select(name => new TableFieldSchema { Name = name, Type = "STRING", Mode = "NULLABLE" })] } };

    private static async Task DetailsRead(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        var id = Guid.NewGuid().ToString();
        using (var search = Session(folder))
        {
            await Build(search, source, id);
            await search.Store.Idle();
            var saved = search.Store.Counts.Saved;
            search.TableRead(id, Billing, "sales", "orders", Shaped("col_0", "col_1", "col_2"));
            search.RoutineRead(id, Billing, "sales", "fn_total", new Routine { RoutineType = "SCALAR_FUNCTION", LastModifiedTime = 1_700_000_100_000, DefinitionBody = "x + 1", Arguments = [] });
            check(search.BigQueryRefreshes.Refreshed == 0, "details read anyway that say what the index holds (a table's, a routine's) change nothing");
            search.TableRead(id, Billing, "sales", "orders", Shaped("col_0", "col_1", "col_2", "added_in_place"));
            await search.FlushPendingApplyAsync();
            await search.Store.Idle();
            check(search.BigQueryRefreshes.Refreshed == 1 && Hits(search, id, "added_in_place") == 1 && Hits(search, id, "customers") == 1 && search.Store.Counts.Saved == saved + 1,
                "details read anyway that differ (a column added in place) replace the object's entry, keep the rest of the dataset, and save it");
            search.TableRead(id, Billing, "sales", "nowhere", Shaped("x"));
            search.TableRead(Guid.NewGuid().ToString(), Billing, "sales", "orders", Shaped("y"));
            check(search.BigQueryRefreshes.Refreshed == 1, "details of an object or a connection the index does not hold change nothing");
        }
        source.Reset();
        source.Projects[Billing]["sales"] = [.. source.Projects[Billing]["sales"].Select(item => item.Name == "orders" ? item with { Columns = 4 } : item)];
        using (var next = Session(folder))
        {
            var again = Guid.NewGuid().ToString();
            await Build(next, source, again);
            var salesUnit = next.IndexOf(again)?.Get(Billing + "\u0001sales");
            // T-4 tiered reload keeps Children cold at connect; loading Children on demand from disk surfaces the refreshed column with zero tables.get.
            var loadedPart = await next.LoadPartAsync(again, Billing + "\u0001sales", IndexLedgerTier.Children);
            check(salesUnit is not null && loadedPart == PartLoadOutcome.Attached && Hits(next, again, "added_in_place") == 1 && source.TableCalls == 0,
                "a new session loads the refreshed details from the saved index, with no tables.get");
        }
    }

    /// <summary>K1: the background re-read meeting an object gone makes its dataset due, unless DDL already marked the dataset or
    /// its project (whose read whole re-lists it): such a dataset is not due as well, so it counts once.</summary>
    private static async Task SweepGone(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        var clock = new Clock(DateTime.UtcNow);
        using var search = Session(folder);
        search.UtcNow = () => clock.Now;
        search.SweepIdle = TimeSpan.FromMilliseconds(20);
        search.SweepPace = TimeSpan.FromMilliseconds(1);
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();
        check(await WaitUntilAsync(() => search.Sweeps == 1), "the background re-read starts after the build");
        var visited = new System.Collections.Concurrent.ConcurrentDictionary<string, bool>(StringComparer.Ordinal);
        search.SweepGetting = (project, dataset, _) => { visited[project + "/" + dataset] = true; return Task.CompletedTask; };
        // Every table's get answers NOT_FOUND: each was dropped since the listing.
        source.OnTable = (_, _, _, _) => Task.FromException(new RequestException("NOT_FOUND", "Not found."));
        search.MarkStale(id, Billing, "sales");
        search.MarkProjectStale(id, "proj-b");
        clock.Now = DateTime.UtcNow + search.SweepAfter;
        var all = new[] { Billing + "/sales", Billing + "/ops", "proj-b/ds1", "proj-b/ds2" };
        var swept = await WaitUntilAsync(() => all.All(visited.ContainsKey) && search.DueOf(id).Contains(Billing + "ops"));
        source.OnTable = null;
        search.SweepGetting = null;
        var due = search.DueOf(id);
        check(swept && due is [var only] && only == Billing + "ops" && search.IndexStatus(new(id), bigQuery: true).Status.Stale == 3,
            "an object gone makes an unmarked dataset due, and leaves a dataset marked by DDL, or in a project marked whole, marked only: three counted ("
            + string.Join(", ", visited.Keys.Order(StringComparer.Ordinal)) + "; due " + string.Join(", ", due) + ")");
        search.Forget(id);
    }

    /// <summary>An object gone is no failed get: it neither counts toward the pass giving up after three failed gets in a row nor
    /// breaks such a run, three gone in a row stop the pass quietly, and the next pass goes on after the gone objects.</summary>
    private static async Task SweepGoneRuns(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = new Source();
        // Each dataset's tables in the order the pass gets them, with each get's answer: o answers, g is gone (NOT_FOUND), f fails.
        var scripts = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["mixed"] = "oggfoo",
            ["plain"] = "ffffo",
            ["failing"] = "fgfgfo",
            ["gonerun"] = "gfgggo",
            ["resets"] = "ggfggoggo",
            ["paged"] = "oggooo",
        };
        foreach (var (dataset, script) in scripts)
            source.Add(Billing, dataset, [.. script.Select((_, at) => new Item("TABLE", dataset + "_" + at, 1_700_000_000_000))]);
        using var search = Session(folder);
        search.SweepPace = TimeSpan.Zero;
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();
        static int At(string name) => int.Parse(name[(name.LastIndexOf('_') + 1)..], CultureInfo.InvariantCulture);
        var gets = new System.Collections.Concurrent.ConcurrentQueue<string>();
        search.SweepGetting = (_, _, name) => { gets.Enqueue(name); return Task.CompletedTask; };
        source.OnTable = (_, dataset, table, _) => scripts[dataset][At(table)] switch
        {
            'g' => Task.FromException(new RequestException("NOT_FOUND", "Not found.")),
            'f' => Task.FromException(new RequestException("BACKEND_ERROR", "Failed.")),
            _ => Task.CompletedTask,
        };
        async Task<string> Pass(string dataset)
        {
            gets.Clear();
            await search.SweepDatasetForTestsAsync(id, Billing, dataset, source, CancellationToken.None);
            await search.Store.Idle();
            return string.Concat(gets.Select(name => At(name).ToString(CultureInfo.InvariantCulture)));
        }

        var mixed = await Pass("mixed");
        check(mixed == "012345" && search.DueOf(id).Contains(Billing + "\u0001mixed") && Hits(search, id, "mixed_1") == 1 && Hits(search, id, "mixed_2") == 1,
            "objects gone among answered ones do not end the pass: it gets the rest, makes the dataset due and leaves the gone objects held (" + mixed + ")");
        var plain = await Pass("plain");
        check(plain == "012", "three failed gets in a row end the pass (" + plain + ")");
        var failing = await Pass("failing");
        check(failing == "01234", "three failed gets in a row still end the pass, and gone objects between them neither count nor break the run (" + failing + ")");
        var goneRun = await Pass("gonerun");
        check(goneRun == "01234", "three objects gone in a row stop the pass, and a failed get before them breaks such a run (" + goneRun + ")");
        var resets = await Pass("resets");
        check(resets == "012345678", "an answered or failed get breaks a run of gone objects (" + resets + ")");
        search.SweepObjects = 3;
        try
        {
            var first = await Pass("paged");
            var next = await Pass("paged");
            check(first == "012" && next == "345", "the next pass goes on after the objects found gone, without getting them again (" + first + ", " + next + ")");
        }
        finally { search.SweepObjects = 1000; }
        source.OnTable = null;
        search.SweepGetting = null;
        search.Forget(id);
    }

    /// <summary>A dataset listed again between two passes may have dropped or gained objects before where the next pass starts: it
    /// goes on from the object it would have got next, wherever that object now is, so no live object is skipped or got twice.</summary>
    private static async Task SweepResumesAtNext(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = new Source();
        static Item Table(string name) => new("TABLE", name, 1_700_000_000_000);
        source.Add(Billing, "gone", [.. "abcdef".Select(at => Table("gone_" + at))]);
        source.Add(Billing, "dropped", [.. "abcdef".Select(at => Table("dropped_" + at))]);
        source.Add(Billing, "added", [.. "abcdef".Select(at => Table("added_" + at))]);
        source.Add(Billing, "anchor", [.. "abcdef".Select(at => Table("anchor_" + at))]);
        source.Add(Billing, "failed", [.. "abcdef".Select(at => Table("failed_" + at))]);
        source.Add(Billing, "kept", [.. "abcdef".Select(at => Table("kept_" + at))]);
        using var search = Session(folder);
        search.SweepPace = TimeSpan.Zero;
        search.SweepObjects = 3;
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();
        var gets = new System.Collections.Concurrent.ConcurrentQueue<string>();
        search.SweepGetting = (_, _, name) => { gets.Enqueue(name[(name.IndexOf('_') + 1)..]); return Task.CompletedTask; };
        var gone = new HashSet<string>(StringComparer.Ordinal);
        var failed = new HashSet<string>(StringComparer.Ordinal);
        source.OnTable = (_, _, table, _) => gone.Contains(table) ? Task.FromException(new RequestException("NOT_FOUND", "Not found."))
            : failed.Contains(table) ? Task.FromException(new RequestException("BACKEND_ERROR", "Failed.")) : Task.CompletedTask;
        async Task<string> Pass(string dataset)
        {
            gets.Clear();
            await search.SweepDatasetForTestsAsync(id, Billing, dataset, source, CancellationToken.None);
            await search.Store.Idle();
            return string.Concat(gets);
        }
        async Task Relist(string dataset, Func<List<Item>, List<Item>> change)
        {
            source.Projects[Billing][dataset] = change(source.Projects[Billing][dataset]);
            if (!search.DueOf(id).Contains(Billing + "\u0001" + dataset)) search.MarkStale(id, Billing, dataset);
            await search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Stale: true), source, CancellationToken.None);
            await search.Store.Idle();
        }

        // Two objects dropped since the listing: the first pass finds them gone, and the dataset's next search lists it without them.
        gone.UnionWith(["gone_b", "gone_c"]);
        var first = await Pass("gone");
        await Relist("gone", items => [.. items.Where(item => !gone.Contains(item.Name))]);
        var next = await Pass("gone");
        check(first == "abc" && next == "def", "a pass after the dataset is listed again without the objects found gone starts at the first object not yet read ("
            + first + ", " + next + ")");

        // The object the next pass would start at is dropped too before the re-list: the pass starts at the first live object after it.
        gone.Add("anchor_b");
        var anchor = await Pass("anchor");
        gone.Add("anchor_d");
        await Relist("anchor", items => [.. items.Where(item => !gone.Contains(item.Name))]);
        anchor += ", " + await Pass("anchor");
        check(anchor == "abc, ef", "a pass after a re-list that dropped both the gone objects and the next object starts at the first live object after them ("
            + anchor + ")");

        // A failed get before the gone objects: the next pass starts after the gone ones, not at one of them.
        failed.Add("failed_a");
        gone.UnionWith(["failed_b", "failed_c"]);
        var afterFailed = await Pass("failed");
        await Relist("failed", items => [.. items.Where(item => !gone.Contains(item.Name))]);
        afterFailed += ", " + await Pass("failed");
        check(afterFailed == "abc, def", "a pass whose failed get came before its gone objects goes on, after a re-list, at the first object it has not read ("
            + afterFailed + ")");

        // The same without a re-list: the gone objects are still listed, and the next pass does not get them again.
        failed.Add("kept_a");
        gone.UnionWith(["kept_b", "kept_c"]);
        var kept = await Pass("kept");
        kept += ", " + await Pass("kept");
        check(kept == "abc, def", "a pass whose failed get came before its gone objects goes on after them while they are still listed (" + kept + ")");

        // An unrelated re-list drops an object, or adds two, before where the next pass starts: the pass goes on from its object.
        var dropped = await Pass("dropped");
        await Relist("dropped", items => [.. items.Where(item => item.Name != "dropped_b")]);
        dropped += ", " + await Pass("dropped");
        check(dropped == "abc, def", "a dataset listed again with an object dropped before where the next pass starts goes on from the object it would have got next ("
            + dropped + ")");
        var added = await Pass("added");
        await Relist("added", items => [.. items[..1], Table("added_a1"), Table("added_a2"), .. items[1..]]);
        added += ", " + await Pass("added");
        check(added == "abc, def", "a dataset listed again with objects added before where the next pass starts goes on from the object it would have got next ("
            + added + ")");
        source.OnTable = null;
        search.SweepGetting = null;
        search.Forget(id);
    }

    private static async Task Sweep(Action<bool, string> check)
    {
        using var folder = new Folder();
        var source = World();
        var clock = new Clock(DateTime.UtcNow);
        using var search = Session(folder);
        search.UtcNow = () => clock.Now;
        search.SweepIdle = TimeSpan.FromMilliseconds(20);
        search.SweepPace = TimeSpan.FromMilliseconds(1);
        // Fewer objects a pass than the sales dataset holds: its passes go on from where the last one stopped.
        search.SweepObjects = 2;
        var id = Guid.NewGuid().ToString();
        var early = 0;
        var due = DateTime.MaxValue;
        var building = false;
        var whileBuilding = 0;
        var gate = (TaskCompletionSource?)null;
        var entered = (TaskCompletionSource?)null;
        search.SweepGetting = async (_, _, _) =>
        {
            if (clock.Now < due) Interlocked.Increment(ref early);
            if (Volatile.Read(ref building)) Interlocked.Increment(ref whileBuilding);
            if (gate is { } held) { entered?.TrySetResult(); await held.Task; }
        };
        int inflight = 0, most = 0;
        source.OnTable = async (_, _, _, _) =>
        {
            var now = Interlocked.Increment(ref inflight);
            if (now > Volatile.Read(ref most)) Volatile.Write(ref most, now);
            await Task.Yield();
            Interlocked.Decrement(ref inflight);
        };
        await Build(search, source, id);
        await search.Store.Idle();
        check(await WaitUntilAsync(() => search.Sweeps == 1) && search.BigQueryRefreshes.SweepGets == 0, "a full build starts one background re-read, which gets nothing while details are fresh");
        // The build's own gets run several at once: only the background re-read's are counted from here.
        source.Reset();
        Volatile.Write(ref most, 0);
        source.Projects[Billing]["sales"] = [.. source.Projects[Billing]["sales"].Select(item => item.Name == "orders" ? item with { Columns = 6 } : item)];
        // The reads were made after the clock was set: details are due a pass after the last of them.
        due = DateTime.UtcNow + search.SweepAfter;
        clock.Now = due;
        // A get is counted as it starts: wait for the calls themselves to have landed too.
        check(await WaitUntilAsync(() => search.BigQueryRefreshes is { SweepGets: >= 9, SweepRewrites: >= 1 } && source.TableCalls + source.RoutineCalls >= 9) && Hits(search, id, "col_5") == 1,
            "once details are due it gets every held object's details again and holds the column changed in place");
        await search.Store.Idle();
        check(Volatile.Read(ref early) == 0 && Volatile.Read(ref most) == 1 && search.BigQueryRefreshes is { SweepGets: 9, SweepRewrites: 1 } && source.TableCalls == 8 && source.RoutineCalls == 1,
            "it gets nothing before they are due, one object at a time, each object once, and rewrites only the dataset that changed ("
            + $"early {Volatile.Read(ref early)}, most {Volatile.Read(ref most)}, {search.BigQueryRefreshes}, tables {source.TableCalls}, routines {source.RoutineCalls})");

        // A build that starts mid-pass: the get under way ends, and no other is made until the build is done.
        gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        due = clock.Now + search.SweepAfter;
        clock.Now = due;
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(15));
        var listing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        source.OnDatasets = async (_, token) => { listing.TrySetResult(); await release.Task.WaitAsync(token); };
        var rebuild = Build(search, source, id);
        await listing.Task.WaitAsync(TimeSpan.FromSeconds(15));
        Volatile.Write(ref building, true);
        var gets = search.BigQueryRefreshes.SweepGets;
        var held = gate;
        gate = null;
        held.SetResult();
        var calls = source.TableCalls + source.RoutineCalls;
        await WaitUntilAsync(() => source.TableCalls + source.RoutineCalls > calls);
        Volatile.Write(ref building, false);
        source.OnDatasets = null;
        release.SetResult();
        await rebuild;
        check(Volatile.Read(ref whileBuilding) == 0 && search.BigQueryRefreshes.SweepGets >= gets, "a build pauses the background re-read: it makes no get while the build runs");
        search.Forget(id);
        check(await WaitUntilAsync(() => search.Sweeps == 0), "closing the connection ends its background re-read");

        // A connection that closes as its build ends: no background re-read starts on what it left.
        var late = Guid.NewGuid().ToString();
        var starts = search.SweepStarts;
        search.BeforeSweep = () => search.Forget(late);
        try { await Build(search, source, late); } catch (RequestException) { }
        finally { search.BeforeSweep = null; }
        check(search.SweepStarts == starts && search.Sweeps == 0, "a connection closed as its build ends starts no background re-read");
    }

    /// <summary>
    /// Verifies DueOnUseLocked checks retry eligibility before computing FreeRetryRoomBytes (0 ledger/pool walks during the check
    /// interval), reuses ONE hoisted FreeRetryRoomSnapshot across multiple due cut units, skips snapshots when NeededBytes >= Limit/2,
    /// and computes exact per-unit credit deltas identical to FreeRetryRoomBytes across unevictable, leased, evictable, hydrated-only,
    /// and unledgered units.
    /// </summary>
    private static async Task CutUnitRetryRoomChecksAsync(Action<bool, string> check)
    {
        const long MiB = 1024L * 1024;
        var keyBase64 = Convert.ToBase64String([.. Enumerable.Range(0, 32).Select(i => (byte)(i * 23 + 5))]);
        var dir = Path.Combine(Path.GetTempPath(), "varia-fresh-retry-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var clock = new Clock(Start);
            var limits = new ObjectIndexLimits { MemoryBytes = 512 * MiB };
            using var search = new ObjectSearchService(new ProfileHost(), limits) { UtcNow = () => clock.Now, EvictionEnabled = true };
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", Path.Combine(dir, IndexStoreLimits.FolderName), 64, keyBase64));
            await search.Store.WaitAsync(CancellationToken.None);

            var connId = Guid.NewGuid().ToString("D");
            var scope = IndexStoreScope.SqlServer("srv-fresh-retry", "sa", ownDatabase: false)!;
            var conn = search.IndexForChecks(connId, scope);

            DatabaseIndex MakePooledCutUnit(string db, long neededBytes, string uniqueName, bool sharedWithOthers = true)
            {
                var b = new ObjectTable.Builder();
                b.Text("dbo");
                b.Text(uniqueName);
                if (sharedWithOthers) b.Text("SharedTable");
                b.Add("table", "Tables", null, "dbo", uniqueName, null, false);
                if (sharedWithOthers) b.Add("table", "Tables", null, "dbo", "SharedTable", null, false);
                var table = b.Build();
                var copies = new object?[table.Texts.Count];
                for (var i = 0; i < copies.Length; i++)
                    if (table.Texts[i] is { } text) copies[i] = search.Pool.TryAcquire(text, 0, out _, force: true, namesTier: i < table.NameTextCount);
                var pooled = table.WithTexts(copies);
                var (n, c, d) = pooled.ComputeTierStructuralBytes(null, true);
                search.Budget.Force(n + c + d);
                return new DatabaseIndex(db, pooled, n + c + d, modules: 0, cut: 1, readAt: Start, pooled: true)
                {
                    DefinitionsLeftOut = true,
                    LeftOut = 1,
                    NeededBytes = neededBytes,
                    Number = search.Store.ReadNumber()
                };
            }

            // Four held cut units needing 220 MiB each (below 512/2 = 256 MiB) + one huge cut unit needing 300 MiB (>= Limit/2).
            var cutUnits = Enumerable.Range(1, 4).Select(i => MakePooledCutUnit($"CutDb{i}", 220 * MiB, $"CutOrders_{i}")).ToArray();
            var hugeUnit = MakePooledCutUnit("HugeCutDb", 300 * MiB, "HugeOrders");
            foreach (var u in cutUnits) conn.Put(u);
            conn.Put(hugeUnit);
            await search.Store.Idle();
            // Also record an unheld TOO_LARGE unit (listed, not held).
            search.CompleteSimulatedListing(connId, ["CutDb1", "CutDb2", "CutDb3", "CutDb4", "HugeCutDb", "UnheldTooLarge"]);
            search.RecordNeedForChecks(connId, "UnheldTooLarge", 220 * MiB);

            // 1. Snapshot equivalence check in BOTH budgetFreeRoom-bound and planFree-bound regimes (never masked by Limit/2):
            //    covers multi-tier units (Names > IndexStub.Bytes, Children, Definitions, LookupBytes > 0), mixed leased+evictable
            //    tiers, forced resource texts (forcedRefs > 0) shared with evictable/unledgered units, unevictable, hydrated-only,
            //    unledgered, and null creditUnit.
            {
                var eqDir = Path.Combine(dir, "eq");
                Directory.CreateDirectory(eqDir);
                const long eqLimit = 512 * 1024L;
                var eqLimits = new ObjectIndexLimits { MemoryBytes = eqLimit, NamesReserveBytes = 64 * 1024L };
                using var eqSearch = new ObjectSearchService(new ProfileHost(), eqLimits) { UtcNow = () => clock.Now, EvictionEnabled = true };
                eqSearch.Store.Configure(new IndexStoreConfigureArgs("encrypted", Path.Combine(eqDir, IndexStoreLimits.FolderName), 64, keyBase64));
                await eqSearch.Store.WaitAsync(CancellationToken.None);

                var eqConnId = Guid.NewGuid().ToString("D");
                var eqConn = eqSearch.IndexForChecks(eqConnId, IndexStoreScope.SqlServer("srv-fresh-eq", "sa", ownDatabase: false)!);

                DatabaseIndex BuildMultiTierUnit(string db, string prefix, int tableCount, bool withChildrenAndDefs, bool withLookup, string? extraSharedText = null)
                {
                    var b = new ObjectTable.Builder();
                    b.Text("dbo");
                    if (extraSharedText is not null) b.Text(extraSharedText);
                    var firstTable = -1;
                    for (var i = 0; i < tableCount; i++)
                    {
                        var tName = i == 0 && extraSharedText is not null ? extraSharedText : $"{prefix}_Table_{i:D2}";
                        b.Text(tName);
                        var at = b.Add("table", "Tables", null, "dbo", tName, null, false);
                        if (firstTable < 0) firstTable = at;
                        if (withChildrenAndDefs)
                        {
                            var details = b.Details;
                            var intTypeId = b.Text("int");
                            var intType = details.AddType(intTypeId, -1, 56, 56, false, false);
                            var cName = $"{prefix}_Col_{i:D2}";
                            b.Text(cName);
                            var col = b.Add("column", "Columns", null, null, cName, null, false);
                            b.Attach(col, at, false);
                            details.SetTyped(col, intType, 4, 10, 0, 1, TypedFlags.Identity);
                        }
                    }
                    if (withChildrenAndDefs)
                    {
                        var vName = $"{prefix}_View";
                        b.Text(vName);
                        var vAt = b.Add("view", "Views", null, "dbo", vName, null, false);
                        var def = DefinitionText.Hold($"CREATE VIEW dbo.{vName} AS SELECT 1 AS x -- {prefix} " + new string('D', 120));
                        b.Text(def);
                        b.SetDefinition(vAt, def, cut: false);
                    }
                    var raw = b.Build();
                    var copies = new object?[raw.Texts.Count];
                    for (var i = 0; i < copies.Length; i++)
                        if (raw.Texts[i] is { } text) copies[i] = eqSearch.Pool.TryAcquire(text, 0, out _, force: true, namesTier: i < raw.NameTextCount);
                    var pooled = raw.WithTexts(copies);
                    var (n, c, d) = pooled.ComputeTierStructuralBytes(null, true);
                    eqSearch.Budget.Force(n + c + d);
                    var u = new DatabaseIndex(db, pooled, n + c + d, modules: withChildrenAndDefs ? 1 : 0, cut: 0, readAt: Start, pooled: true)
                    {
                        Number = eqSearch.Store.ReadNumber()
                    };
                    if (withLookup) _ = u.Lookup(eqSearch.Budget);
                    return u;
                }

                // Pin a forced resource text (forcedRefs > 0) shared with evictable and unledgered units.
                const string forcedSharedText = "SharedForcedResourceTable";
                var acquiredForced = eqSearch.Pool.TryAcquire(forcedSharedText, 0, out _, force: true, namesTier: false, forcedTier: true);
                check(acquiredForced is not null && eqSearch.Pool.AllRefCounts(forcedSharedText).ForcedRefs == 1,
                    "snapshot equivalence setup acquired forced resource text");

                try
                {
                    var mixedUnit = BuildMultiTierUnit("MixedDb", "Mix", tableCount: 30, withChildrenAndDefs: true, withLookup: true, extraSharedText: forcedSharedText);
                    var evictUnit = BuildMultiTierUnit("EvictDb", "Ev", tableCount: 25, withChildrenAndDefs: true, withLookup: true, extraSharedText: "SharedBetweenEvictAndUnledgered");
                    var unevictUnit = BuildMultiTierUnit("UnevictDb", "Un", tableCount: 25, withChildrenAndDefs: true, withLookup: false, extraSharedText: "SharedWithUnevict");
                    unevictUnit.PendingPass2 = true;
                    var hydratedUnit = BuildMultiTierUnit("HydratedDb", "Hyd", tableCount: 20, withChildrenAndDefs: true, withLookup: false);
                    hydratedUnit.HydratedOnly = true;
                    hydratedUnit.SaveWhenHeld = false;
                    var leasedUnit = BuildMultiTierUnit("LeasedDb", "Lsd", tableCount: 20, withChildrenAndDefs: true, withLookup: true, extraSharedText: "SharedWithUnevict");

                    eqConn.Put(mixedUnit);
                    eqConn.Put(evictUnit);
                    eqConn.Put(unevictUnit);
                    eqConn.Put(hydratedUnit);
                    eqConn.Put(leasedUnit);
                    await eqSearch.Store.Idle();

                    var unledgeredUnit = BuildMultiTierUnit("UnledgeredDb", "Unl", tableCount: 15, withChildrenAndDefs: true, withLookup: true, extraSharedText: forcedSharedText);
                    // Also add a second unledgered unit sharing a non-forced evictable text.
                    var unledgeredEvictShare = BuildMultiTierUnit("UnledgeredShareDb", "UnlS", tableCount: 12, withChildrenAndDefs: false, withLookup: false, extraSharedText: "SharedBetweenEvictAndUnledgered");

                    check(mixedUnit.TierCharges.Names > IndexStub.Bytes && mixedUnit.TierCharges.Children > 0
                        && mixedUnit.TierCharges.Definitions > 0 && mixedUnit.LookupBytes > 0,
                        $"snapshot equivalence fixture has multi-tier structural charges and LookupBytes > 0 (Names={mixedUnit.TierCharges.Names}, Children={mixedUnit.TierCharges.Children}, Defs={mixedUnit.TierCharges.Definitions}, Lookup={mixedUnit.LookupBytes})");

                    using (var mixNamesLease = mixedUnit.Lease(IndexLedgerTier.Names))
                    using (var fullLeasedNames = leasedUnit.Lease(IndexLedgerTier.Names))
                    using (var fullLeasedChild = leasedUnit.Lease(IndexLedgerTier.Children))
                    using (var fullLeasedDefs = leasedUnit.Lease(IndexLedgerTier.Definitions))
                    {
                        long[] floors = [0, eqLimits.NamesReserveBytes, eqSearch.BigQueryNamesFloor];
                        DatabaseIndex?[] candidates = [null, mixedUnit, evictUnit, unevictUnit, hydratedUnit, leasedUnit, unledgeredUnit, unledgeredEvictShare];

                        // Regime A: budgetFreeRoom-bound (unledgered forced hold pushes 0 < budgetFreeRoom < Limit/2 and < planFree).
                        const long budgetPressure = 230 * 1024L;
                        eqSearch.Budget.Force(budgetPressure);
                        try
                        {
                            var snapA = eqSearch.CaptureFreeRetryRoomSnapshot();
                            var eqA = true;
                            var unclampedA = true;
                            var distinctA = new HashSet<long>();
                            foreach (var f in floors)
                            {
                                foreach (var cand in candidates)
                                {
                                    var got = snapA.Compute(f, cand);
                                    var want = eqSearch.FreeRetryRoomBytes(f, cand);
                                    if (got != want) eqA = false;
                                    if (got <= 0 || got >= eqLimit / 2) unclampedA = false;
                                    distinctA.Add(got);
                                }
                            }
                            check(eqA && unclampedA && distinctA.Count >= 5,
                                $"FreeRetryRoomSnapshot.Compute matches FreeRetryRoomBytes in budgetFreeRoom-bound regime with unclamped distinct deltas (eq={eqA}, unclamped={unclampedA}, distinct={distinctA.Count})");
                        }
                        finally
                        {
                            eqSearch.Budget.Release(budgetPressure);
                        }

                        // Regime B: planFree-bound (add stub-only saved units so stubs charge planFree while releasing budget.Used,
                        // pushing 0 < planFree < Limit/2 and < budgetFreeRoom).
                        var stubUnits = new List<DatabaseIndex>(750);
                        for (var s = 0; s < 750; s++)
                        {
                            var su = new DatabaseIndex($"StubDb{s:D3}", ObjectTable.Of([]), 0, 0, 0, readAt: Start)
                            {
                                Number = eqSearch.Store.ReadNumber(),
                                SaveWhenHeld = false
                            };
                            su.MarkDiskGone(IndexLeftOutCause.DiskSpace);
                            eqConn.Put(su);
                            eqConn.Evict(su, IndexLedgerTier.Names);
                            stubUnits.Add(su);
                        }
                        // Confirm stub-only units actually pulled planFree strictly below budgetFreeRoom and Limit/2.
                        var baseFreeB = eqSearch.FreeRetryRoomBytes(0, null);
                        var snapB = eqSearch.CaptureFreeRetryRoomSnapshot();
                        var eqB = true;
                        var unclampedB = true;
                        var distinctB = new HashSet<long>();
                        foreach (var f in floors)
                        {
                            foreach (var cand in candidates)
                            {
                                var got = snapB.Compute(f, cand);
                                var want = eqSearch.FreeRetryRoomBytes(f, cand);
                                if (got != want) eqB = false;
                                if (got <= 0 || got >= eqLimit / 2) unclampedB = false;
                                distinctB.Add(got);
                            }
                        }
                        check(eqB && unclampedB && distinctB.Count >= 5 && baseFreeB < eqSearch.Budget.Free - (eqLimits.Shares.HeldBack + eqLimits.Shares.PendingDetailsHoldBack),
                            $"FreeRetryRoomSnapshot.Compute matches FreeRetryRoomBytes in planFree-bound regime with unclamped distinct deltas (eq={eqB}, unclamped={unclampedB}, distinct={distinctB.Count}, baseFree={baseFreeB})");
                    }

                    eqConn.Abandon(unledgeredUnit);
                    eqConn.Abandon(unledgeredEvictShare);
                }
                finally
                {
                    if (acquiredForced is not null) eqSearch.Pool.ReleaseResource([acquiredForced], [true]);
                    eqSearch.Forget(eqConnId);
                }
                await WaitUntilAsync(() => eqSearch.Budget.Used == 0);
                check(eqSearch.Budget.Used == 0, $"snapshot equivalence fixture drains budget to 0 (Used={eqSearch.Budget.Used})");
            }

            // Hold 260 MiB so free retry room at 512 MiB limit is well below 220 MiB.
            const long pressure = 260 * MiB;
            search.Budget.Force(pressure);
            var snapsBefore = search.RetryRoomSnapshotsForChecks;

            // 2. First search seeds freshness clocks (both held and unheld RecordedNeed) with ZERO retry-room snapshots.
            _ = Find(search, connId, "Orders");
            check(search.RetryRoomSnapshotsForChecks == snapsBefore && search.DueOf(connId).Count == 0,
                $"first search seeds cut-unit clocks with 0 retry-room snapshots (snaps={search.RetryRoomSnapshotsForChecks - snapsBefore})");

            // 3. Repeated searches inside SqlCheckAfter perform ZERO retry-room snapshots!
            clock.Now = Start + ObjectSearchService.SqlCheckAfter - TimeSpan.FromMinutes(1);
            for (var i = 0; i < 10; i++)
                _ = Find(search, connId, "Orders");
            check(search.RetryRoomSnapshotsForChecks == snapsBefore && search.DueOf(connId).Count == 0,
                $"10 repeated searches inside SqlCheckAfter with 5 held + 1 unheld cut units take 0 retry-room snapshots (snaps={search.RetryRoomSnapshotsForChecks - snapsBefore})");

            // 4. Advance past SqlCheckAfter: whole-server search across all 4 held + 1 unheld due cut units takes ONLY ONE snapshot
            //    (hoisted and reused across all 5 units, while HugeCutDb >= Limit/2 skips snapshot) and withholds due marks.
            clock.Now = Start + ObjectSearchService.SqlCheckAfter;
            _ = Find(search, connId, "Orders");
            var snapsOnDue = search.RetryRoomSnapshotsForChecks - snapsBefore;
            check(snapsOnDue == 1 && search.DueOf(connId).Count == 0,
                $"whole-server search with 5 due cut units takes exactly 1 hoisted retry-room snapshot and withholds due marks while room <= needed (snaps={snapsOnDue}, due={search.DueOf(connId).Count})");

            // 5. Searching only HugeCutDb (NeededBytes >= Limit/2) skips snapshot completely even past SqlCheckAfter.
            var snapsBeforeHuge = search.RetryRoomSnapshotsForChecks;
            _ = Find(search, connId, "HugeOrders", database: "HugeCutDb");
            check(search.RetryRoomSnapshotsForChecks == snapsBeforeHuge && search.DueOf(connId).Count == 0,
                $"due cut unit with NeededBytes >= Limit/2 takes 0 retry-room snapshots (snaps={search.RetryRoomSnapshotsForChecks - snapsBeforeHuge})");

            // 6. Release pressure -> next search takes 1 hoisted snapshot and grants due marks to all 4 held cut units + unheld unit!
            search.Budget.Release(pressure);
            var snapsBeforeGrant = search.RetryRoomSnapshotsForChecks;
            _ = Find(search, connId, "Orders");
            var snapsOnGrant = search.RetryRoomSnapshotsForChecks - snapsBeforeGrant;
            var dueNow = search.DueOf(connId);
            var allGranted = cutUnits.All(u => dueNow.Contains(u.Database)) && dueNow.Contains("UnheldTooLarge") && !dueNow.Contains("HugeCutDb");
            check(snapsOnGrant == 1 && allGranted,
                $"releasing pressure grants due marks to all 5 eligible cut units in 1 hoisted snapshot while keeping HugeCutDb withheld (snaps={snapsOnGrant}, due={string.Join(",", dueNow)})");

            // 7. Subsequent searches immediately afterward (clock reset to now) perform 0 snapshots again.
            var snapsAfterGrant = search.RetryRoomSnapshotsForChecks;
            for (var i = 0; i < 5; i++)
                _ = Find(search, connId, "Orders");
            check(search.RetryRoomSnapshotsForChecks == snapsAfterGrant,
                $"searches after due marks advance clocks take 0 retry-room snapshots (snaps={search.RetryRoomSnapshotsForChecks - snapsAfterGrant})");

            search.Forget(connId);
            await WaitUntilAsync(() => search.Budget.Used == 0);
            check(search.Budget.Used == 0, $"cut-unit retry-room check drains budget to 0 (Used={search.Budget.Used})");
        }
        finally { try { Directory.Delete(dir, recursive: true); } catch { } }
    }

    // ---- be-search-index-1: AUTO_CLOSE / SINGLE_USER bulk exclusion with clean skips and manual refresh ----

    private static async Task ExcludedDatabasesAsync(Action<bool, string> check)
    {
        var clock = new Clock(Start);
        var host = new ProfileHost();
        using var search = new ObjectSearchService(host) { UtcNow = () => clock.Now };
        var id = Guid.NewGuid().ToString("D");

        var bulkNames = new List<string> { "RestrictedDb", "Sales" };
        var excluded = new List<ObjectSearchService.ExcludedDatabase>
        {
            new("AutoCloseDb", AutoClose: true, SingleUser: false),
            new("BothDb", AutoClose: true, SingleUser: true),
            new("SingleUserDb", AutoClose: false, SingleUser: true)
        };
        var readCalls = new System.Collections.Concurrent.ConcurrentQueue<string>();

        search.SqlListDatabasesForChecks = (_, _) => Task.FromResult(new List<string>(bulkNames));
        search.SqlListExcludedForChecks = (_, _) => Task.FromResult(new List<ObjectSearchService.ExcludedDatabase>(excluded));
        search.SqlDatabaseReaderForChecks = (_, db, _, _, _, _) =>
        {
            readCalls.Enqueue(db);
            return Task.FromResult<DatabaseIndex?>(Read(db, clock.Now));
        };

        // 1. Full build indexes bulk-listed databases (including RESTRICTED_USER) and reports AUTO_CLOSE / SINGLE_USER as skipped without opening them.
        var built = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D")), CancellationToken.None);
        var readSet = readCalls.ToHashSet(StringComparer.Ordinal);
        check(built.Status.State == "ready" && built.Status.Indexed == 2 && readSet.SetEquals(["RestrictedDb", "Sales"])
            && !readSet.Contains("AutoCloseDb") && !readSet.Contains("SingleUserDb") && !readSet.Contains("BothDb"),
            $"bulk build indexes normal and RESTRICTED_USER databases without opening AUTO_CLOSE or SINGLE_USER databases (reads={string.Join(",", readSet)})");
        check(built.Status.Skipped.Select(s => (s.Database, s.Code)).SequenceEqual([
                ("AutoCloseDb", ObjectSearchService.AutoCloseSkipCode),
                ("BothDb", ObjectSearchService.SingleUserSkipCode),
                ("SingleUserDb", ObjectSearchService.SingleUserSkipCode)
            ]) && built.Status.Skipped.Single(s => s.Database == "BothDb").Message.Contains("AUTO_CLOSE", StringComparison.Ordinal),
            "bulk build reports excluded AUTO_CLOSE and SINGLE_USER databases cleanly in listing order");
        var lookup = search.Lookup(id);
        check(lookup?.Database("AutoCloseDb") is { State: LookupState.Skipped, Skip.Code: ObjectSearchService.AutoCloseSkipCode }
            && lookup.Database("SingleUserDb") is { State: LookupState.Skipped, Skip.Code: ObjectSearchService.SingleUserSkipCode }
            && lookup.Database("RestrictedDb") is { State: LookupState.Ready or LookupState.Partial, Held: not null, Skip: null },
            "editor lookup sees excluded databases as Skipped with their reason and RESTRICTED_USER as held without skip");

        // 2. Manual single-database Refresh (exact and case-insensitive) indexes an excluded database and clears its skip.
        readCalls.Clear();
        var refreshedAuto = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D"), Stale: true, Database: "AutoCloseDb"), CancellationToken.None);
        var refreshedSingle = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D"), Stale: true, Database: "SINGLEUSERDB"), CancellationToken.None);
        check(readCalls.ToHashSet(StringComparer.Ordinal).SetEquals(["AutoCloseDb", "SingleUserDb"])
            && refreshedSingle.Status.Skipped.Select(s => s.Database).SequenceEqual(["BothDb"])
            && Find(search, id, "AutoCloseDb_orders").Total == 1
            && Find(search, id, "SingleUserDb_orders").Total == 1,
            "manual single-database Refresh indexes AUTO_CLOSE and SINGLE_USER databases, clears their skips, and makes them searchable");

        // 3. Whole-server searches after SqlCheckAfter never mark excluded databases due by age, and checks on other DBs keep manually-refreshed excluded DBs held.
        _ = Find(search, id, "orders"); // Seed clocks.
        clock.Now += ObjectSearchService.SqlCheckAfter;
        _ = Find(search, id, "orders");
        var dueAfterAge = search.DueOf(id);
        check(!dueAfterAge.Contains("AutoCloseDb") && !dueAfterAge.Contains("SingleUserDb") && dueAfterAge.Contains("Sales"),
            $"age-based whole-server search never marks excluded databases due ({string.Join(",", dueAfterAge)})");
        readCalls.Clear();
        var ageCheck = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D"), Stale: true), CancellationToken.None);
        check(!readCalls.Contains("AutoCloseDb") && !readCalls.Contains("SingleUserDb")
            && search.IndexOf(id)?.Get("AutoCloseDb") is not null && search.IndexOf(id)?.Get("SingleUserDb") is not null
            && ageCheck.Status.Skipped.Select(s => s.Database).SequenceEqual(["BothDb"]),
            "stale check of other databases keeps manually-refreshed excluded databases held without re-opening or re-skipping them");

        // 4. DDL marks (explicit and everywhere: true) skip excluded databases, even when manually refreshed and held, so no permanently stuck SqlStale mark can accumulate.
        search.MarkSqlStale(id, "AutoCloseDb");
        search.MarkSqlStale(id, "SingleUserDb");
        search.MarkSqlStaleIn(id, [], everywhere: true);
        var staleAfterDdl = search.SqlStaleOf(id);
        check(!staleAfterDdl.Contains("AutoCloseDb") && !staleAfterDdl.Contains("SingleUserDb") && !staleAfterDdl.Contains("BothDb")
            && staleAfterDdl.Contains("Sales") && staleAfterDdl.Contains("RestrictedDb"),
            $"DDL stale marks (explicit and everywhere) skip excluded databases ({string.Join(",", staleAfterDdl)})");
        _ = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D"), Stale: true), CancellationToken.None);
        check(search.SqlStaleOf(id).Count == 0 && search.IndexStatus(new(id)).Status.Stale is null,
            "after checking normal DDL-marked databases, no stale count remains from excluded databases");

        // 5. Transition to excluded: a DDL-marked database that becomes AUTO_CLOSE/SINGLE_USER before CheckSqlAsync loses its SqlStale mark (no permanently stuck stale badge).
        search.MarkSqlStale(id, "Sales");
        bulkNames.Remove("Sales");
        excluded.Add(new("Sales", AutoClose: true, SingleUser: false));
        var afterBecameExcluded = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D"), Stale: true), CancellationToken.None);
        check(search.SqlStaleOf(id).Count == 0 && afterBecameExcluded.Status.Stale is null,
            $"a DDL-marked database that transitions to AUTO_CLOSE/SINGLE_USER clears its SqlStale mark on CheckSqlAsync (stale={afterBecameExcluded.Status.Stale})");
        // Restore Sales to normal for subsequent transition checks.
        excluded.RemoveAll(e => e.Name == "Sales");
        bulkNames.Add("Sales");
        _ = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D"), Stale: true, CheckAll: true), CancellationToken.None);

        // 6. Transition from excluded: BothDb becomes normal (MULTI_USER + AUTO_CLOSE OFF) -> next check picks it up automatically and clears its skip; a dropped excluded DB loses its skip.
        bulkNames.Add("BothDb");
        excluded.RemoveAll(e => e.Name == "BothDb");
        excluded.Add(new("TempExcluded", AutoClose: true, SingleUser: false));
        search.MarkSqlStale(id, "Sales");
        readCalls.Clear();
        var afterRestore = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D"), Stale: true), CancellationToken.None);
        check(readCalls.Contains("BothDb") && search.IndexOf(id)?.Get("BothDb") is not null
            && afterRestore.Status.Skipped.Select(s => s.Database).SequenceEqual(["TempExcluded"]),
            "a database that leaves AUTO_CLOSE/SINGLE_USER is automatically indexed on the next check and loses its skip");

        excluded.RemoveAll(e => e.Name == "TempExcluded");
        search.MarkSqlStale(id, "Sales");
        var afterDrop = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D"), Stale: true), CancellationToken.None);
        check(afterDrop.Status.Skipped.Count == 0 && search.Lookup(id)?.Database("TempExcluded") is { State: LookupState.Absent },
            "a dropped excluded database has its skip and lookup ledger entry removed on the next check");
    }

    // ---- be-search-index-3: prioritized and capped due-by-age SQL freshness checks with fair advancement ----

    private static async Task SqlDuePrioritizationAndCapAsync(Action<bool, string> check)
    {
        var clock = new Clock(Start);
        var host = new ProfileHost();
        using var search = new ObjectSearchService(host) { UtcNow = () => clock.Now, SqlDueCheckCap = 4 };
        var id = Guid.NewGuid().ToString("D");

        var allNames = Enumerable.Range(0, 12).Select(i => $"Db{i:D2}").ToList();
        var checkedOrder = new List<string>();
        var checkedGate = new object();
        search.SqlListDatabasesForChecks = (_, _) => Task.FromResult(new List<string>(allNames));
        search.SqlDatabaseReaderForChecks = (_, db, _, _, _, _) =>
        {
            lock (checkedGate) checkedOrder.Add(db);
            return Task.FromResult<DatabaseIndex?>(Read(db, clock.Now));
        };

        var built = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D")), CancellationToken.None);
        check(built.Status.Indexed == 12 && search.DueOf(id).Count == 0, "prioritized-cap setup builds all 12 databases");

        // Advance past 15-minute threshold: Db07 matches the search query (hit), Db09 is the active query tab (priority).
        clock.Now += ObjectSearchService.SqlCheckAfter;
        host.Priority = ["Db09"];
        var hitSearch = Find(search, id, "Db07_orders");
        var pass1Due = search.DueOf(id);
        check(hitSearch.Total == 1 && pass1Due.Count == 4 && hitSearch.Index.Stale == 4
            && pass1Due.Contains("Db07") && pass1Due.Contains("Db09") && pass1Due.Contains("Db00") && pass1Due.Contains("Db01"),
            $"whole-server search prioritizes hit (Db07) and active tab (Db09) first and caps due-by-age at 4 ({string.Join(",", pass1Due)})");

        // Repeated searches (keystroke burst) while pass 1 is still pending must not expand Due past the cap.
        for (var i = 0; i < 5; i++)
            _ = Find(search, id, "orders");
        check(search.DueOf(id).Count == 4, $"repeated searches while due batch is pending keep Due capped at 4 (count={search.DueOf(id).Count})");

        // Run CheckSqlAsync for pass 1: checks the 4 due DBs (hit & active first) and clears them from Due.
        checkedOrder.Clear();
        _ = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D"), Stale: true), CancellationToken.None);
        check(checkedOrder.Count == 4 && checkedOrder.ToHashSet(StringComparer.Ordinal).SetEquals(["Db07", "Db09", "Db00", "Db01"]) && search.DueOf(id).Count == 0,
            $"pass 1 check verifies the 4 prioritized databases ({string.Join(",", checkedOrder)})");

        // Pass 2 (1 second later): deferred databases kept their old Tried clock, so the next 4 advance fairly!
        clock.Now += TimeSpan.FromSeconds(1);
        host.Priority = [];
        _ = Find(search, id, "orders");
        var pass2Due = search.DueOf(id);
        check(pass2Due.Count == 4 && pass2Due.ToHashSet(StringComparer.Ordinal).SetEquals(["Db02", "Db03", "Db04", "Db05"]),
            $"pass 2 advances fairly to the next 4 stalest databases ({string.Join(",", pass2Due)})");
        checkedOrder.Clear();
        _ = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D"), Stale: true), CancellationToken.None);
        check(checkedOrder.ToHashSet(StringComparer.Ordinal).SetEquals(["Db02", "Db03", "Db04", "Db05"]),
            $"pass 2 check verifies Db02..Db05 ({string.Join(",", checkedOrder)})");

        // Pass 3 (1 second later): picks the final 4 databases so all 12 are covered across 3 passes.
        clock.Now += TimeSpan.FromSeconds(1);
        _ = Find(search, id, "orders");
        var pass3Due = search.DueOf(id);
        check(pass3Due.Count == 4 && pass3Due.ToHashSet(StringComparer.Ordinal).SetEquals(["Db06", "Db08", "Db10", "Db11"]),
            $"pass 3 advances fairly to the remaining 4 databases ({string.Join(",", pass3Due)})");
        checkedOrder.Clear();
        _ = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D"), Stale: true), CancellationToken.None);
        check(checkedOrder.ToHashSet(StringComparer.Ordinal).SetEquals(["Db06", "Db08", "Db10", "Db11"]) && search.DueOf(id).Count == 0,
            $"pass 3 check verifies remaining 4 databases ({string.Join(",", checkedOrder)})");

        // DDL marks and single-database searches are never capped; CheckSqlAsync also caps accumulated single-DB Due marks.
        clock.Now += ObjectSearchService.SqlCheckAfter;
        for (var i = 0; i < 6; i++)
            _ = Find(search, id, "orders", database: $"Db{i:D2}");
        check(search.DueOf(id).Count == 6, $"single-database searches mark each queried database without hitting the whole-server cap (due={search.DueOf(id).Count})");
        // Add 2 DDL marks on top of the 6 due databases: DDL marks must all run + at most 4 due-only DBs in one check pass.
        search.MarkSqlStale(id, "Db10");
        search.MarkSqlStale(id, "Db11");
        host.Priority = ["Db05"];
        checkedOrder.Clear();
        _ = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D"), Stale: true), CancellationToken.None);
        check(checkedOrder.Contains("Db10") && checkedOrder.Contains("Db11") && checkedOrder.Contains("Db05")
            && checkedOrder.Count == 6 && search.DueOf(id).Count == 2,
            $"CheckSqlAsync runs all DDL marks uncapped plus up to cap (4) prioritized due-by-age DBs and leaves overflow in Due ({string.Join(",", checkedOrder)}; remaining={string.Join(",", search.DueOf(id))})");

        // Explicit CheckAll refresh is never capped.
        checkedOrder.Clear();
        _ = await search.IndexAsync(new(id, Guid.NewGuid().ToString("D"), Stale: true, CheckAll: true), CancellationToken.None);
        check(checkedOrder.Count == 12, $"explicit CheckAll refresh checks all 12 databases uncapped (checked={checkedOrder.Count})");
    }
}
