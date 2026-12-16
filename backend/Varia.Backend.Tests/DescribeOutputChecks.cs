using System.Data;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Data.SqlClient;
using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.Explorer;
using Varia.Backend.Language;
using Varia.Backend.Protocol;

namespace Varia.Backend.Tests;

internal static class DescribeOutputChecks
{
    private static readonly JsonSerializerOptions Wire = new(JsonSerializerDefaults.Web);
    private static string Id() => Guid.NewGuid().ToString();
    private static DescribeOutputRequest Sample(string id, string text = "SELECT 7") => new(Id(), Id(), id, 1, 0, "One", 1, text);

    public static async Task RunAsync(Action<bool, string> check)
    {
        const string sql = "DECLARE @n int = 1;\r\nSELECT t.a, CAST(t.b AS varchar(64)) AS code, ISNULL(t.c, @n) FROM dbo.Things AS t WHERE t.a = @n;";
        var read = DescribeRead.Parse(sql, default);
        check(read is { Schema: "dbo", Table: "Things" } && sql[read.Statement.Start..].StartsWith("SELECT", StringComparison.Ordinal) &&
            read.Columns.Select(span => sql[span.Start..span.End]).SequenceEqual(["t.a", "CAST(t.b AS varchar(64))", "ISNULL(t.c, @n)"]),
            "one exact SELECT and only final output offsets after literal declarations");
        foreach (var text in new[]
        {
            "SELECT 1", "SELECT CAST(1 AS tinyint), N'📦' AS [label]", "select count(*) as n from [dbo].[T]",
            "DECLARE @x decimal(10,2)=3; SELECT @x", "SELECT a + b AS total FROM dbo.T WHERE a IS NOT NULL",
            "SELECT LEN([a]) AS n FROM [dbo].[T] WHERE (a IS NULL OR a = 'DROP TABLE dbo.T')"
        }) check(DescribeRead.Parse(text, default) is not null, "positive read grammar: " + text);
        foreach (var text in new[]
        {
            "USE Two; SELECT 1", "USE Two;\nGO\nSELECT 1", "SET NOCOUNT ON; SELECT 1", "SELECT 1; GO", "SELECT 1;\nGO\nSELECT 2",
            "SELECT * FROM dbo.T", "SELECT a FROM T", "SELECT a FROM dbo.#t", "SELECT a FROM dbo.[##t]",
            "SELECT a FROM db.dbo.T", "SELECT a FROM [remote].db.dbo.T", "SELECT a INTO dbo.T", "SELECT 1; DELETE FROM dbo.T",
            "EXEC('SELECT 1')", "WITH x AS (SELECT 1 AS a) SELECT a FROM x", "SELECT a FROM dbo.T WITH (NOLOCK)",
            "SELECT dbo.fn(1)", "SELECT [dbo].[COUNT](a) FROM dbo.T", "SELECT ABS(dbo.fn(1))", "SELECT @@SERVERNAME",
            "SELECT @x", "DECLARE @x int = dbo.fn(1); SELECT @x", "DECLARE @x dbo.T = 1; SELECT @x",
            "SELECT CAST(1 AS dbo.T)", "SELECT (SELECT a FROM dbo.T)", "SELECT a FROM dbo.T WHERE dbo.fn(1) = 1",
            "SELECT a FROM dbo.T WHERE a IN (SELECT b FROM dbo.V)", "SELECT t.a FROM dbo.T t JOIN dbo.V v ON 1=1",
            "SELECT a FROM OPENQUERY(remote, 'SELECT a FROM T')", "SELECT a FROM dbo.T FOR JSON AUTO", "SELECT 1 OPTION (RECOMPILE)",
            "SELECT NEXT VALUE FOR dbo.S", "SELECT x.a FROM dbo.T t", "SELECT 1 AS \"x\"", "SELECT 1,",
            "SELECT " + string.Join(',', Enumerable.Repeat("1", 129))
        }) check(DescribeRead.Parse(text, default) is null, "reject outside grammar: " + text);

        bool Candidate(string text, bool connected = true, string family = "describeSchema")
        {
            var request = new QueryHintRequest(Id(), Id(), 1, text, new LanguageContext(Providers.SqlServer, connected ? Id() : null), [family]);
            var facts = new QueryHintBuilder(request, connected ? 0 : null);
            new TsqlQueryHints(request, "Sales", null, facts, default).Bind();
            return facts.Build().Items.Any(item => item is { Kind: "scope", ReturnsRows: true, DescribeCandidate: true });
        }
        check(Candidate(sql) && Candidate("SELECT 1") && !Candidate(sql, connected: false) && !Candidate(sql, family: "outputType") &&
            !Candidate("SELECT 1; DELETE FROM dbo.T") && !Candidate("SELECT * FROM dbo.T") && !Candidate("USE Other; SELECT 1") &&
            !Candidate("SELECT 1" + new string(' ', DescribeOutputRequest.MaxText)), "only an eligible whole local batch gets a passive action site");

        SqlLint(check);
        await Metadata(check);
        await Dispatch(check);
        await QueuedCancellation(check);
        await DocumentBinding(check);
    }

    private static void SqlLint(Action<bool, string> check)
    {
        using var connection = new SqlConnection();
        var request = Sample(Id(), "SELECT a FROM [dbo].[T]]; DROP TABLE x;--]");
        using var command = DescribeOutputSql.Command(connection, request, DescribeRead.Parse(request.Text, default)!);
        var sql = command.CommandText;
        check(new TSql180Parser(true).Parse(new StringReader(sql), out var errors) is TSqlScript && errors.Count == 0,
            "constant describe batch parses");
        check(sql.StartsWith(SqlService.SessionPrologue, StringComparison.Ordinal),
            "describe metadata under the same SET options as a new query session");
        check(command is { CommandType: CommandType.Text, CommandTimeout: 8 } && sql == DescribeOutputSql.Batch &&
            !sql.Contains("DROP", StringComparison.OrdinalIgnoreCase) && command.Parameters.Count == 4 &&
            command.Parameters["@text"].Value.Equals(request.Text) && command.Parameters["@object"].Value.Equals("T]; DROP TABLE x;--") &&
            command.Parameters.Cast<SqlParameter>().All(p => p.SqlDbType == SqlDbType.NVarChar && p.Size == (p.ParameterName == "@text" ? -1 : 128)),
            "parameterized SQL body and names never become command text");
        check(Regex.Matches(sql, @"\bEXEC(?:UTE)?\b", RegexOptions.IgnoreCase).Count == 1 &&
            sql.Contains("EXEC sys.sp_describe_first_result_set @tsql = @text, @params = NULL, @browse_information_mode = 0;", StringComparison.Ordinal) &&
            Regex.Matches(sql, "@text", RegexOptions.IgnoreCase).Count == 1 &&
            !Regex.IsMatch(sql, @"\b(?:ALTER|INSERT|UPDATE|DELETE|MERGE|DROP|CREATE|TRUNCATE|OPENQUERY|OPENROWSET|USE|sp_executesql)\b", RegexOptions.IgnoreCase),
            "only one EXEC target and no fallback or writes");
        foreach (var required in new[] { "DB_NAME()", "SET LOCK_TIMEOUT", "VIEW DEFINITION", "QUOTENAME(@schema)", "QUOTENAME(@object)",
            "sys.tables", "sys.schemas", "is_external = 0", "is_remote_data_archive_enabled = 0", "is_computed = 1",
            "sys.security_predicates", "sys.sql_expression_dependencies", "user_type_id <> system_type_id" })
            check(sql.IndexOf(required, StringComparison.Ordinal) is var at && at >= 0 && at < sql.IndexOf("EXEC", StringComparison.Ordinal),
                "catalog guard precedes describe: " + required);
    }

    private static async Task Metadata(Action<bool, string> check)
    {
        using var table = new DataTable();
        foreach (var (key, type) in new (string, Type)[] {
            ("is_hidden", typeof(bool)), ("column_ordinal", typeof(int)), ("name", typeof(string)), ("is_nullable", typeof(bool)),
            ("system_type_id", typeof(int)), ("max_length", typeof(short)), ("precision", typeof(byte)), ("scale", typeof(byte)), ("user_type_id", typeof(int))
        }) table.Columns.Add(key, type);
        table.Rows.Add(false, 1, "a", false, 48, 1, 3, 0);
        table.Rows.Add(false, 2, "b", true, 231, 128, 0, 0);
        table.Rows.Add(true, 3, "hidden", true, 48, 1, 3, 0);
        var read = DescribeRead.Parse("SELECT a,b FROM dbo.T", default)!;
        async Task<DescribeOutputResult> Read(bool extra = false)
        {
            using var reader = extra ? new DataTableReader([table, table]) : table.CreateDataReader();
            return await DescribeOutputSql.ReadAsync(reader, read, 4, default);
        }
        check(await Read() is { Status: "available", Version: 4, Columns: [
            { Ordinal: 1, Span.Start: 7, Nullable: false, Type.Base: "tinyint" },
            { Ordinal: 2, Span.Start: 9, Nullable: true, Type.Capacity: { Size: 64, Unit: "utf16" } }] },
            "read exact visible ordinals, lengths, evidence and nullability");
        check(await Read(extra: true) is { Status: "unavailable" }, "extra schemas cannot attach to this read");
        foreach (var key in new[] { "is_hidden", "column_ordinal", "system_type_id", "max_length", "precision", "scale" })
        {
            var old = table.Rows[1][key];
            table.Rows[1][key] = DBNull.Value;
            check(await Read() is { Status: "unavailable", Columns: null }, "reject partial metadata with no " + key);
            table.Rows[1][key] = old;
        }
        table.Rows[1]["is_nullable"] = DBNull.Value;
        check(await Read() is { Status: "available", Columns: [_, { Nullable: null }] },
            "an unknown nullable facet carries no claim about the column");
        table.Rows[1]["is_nullable"] = true;
        foreach (var (key, value) in new (string, object)[] { ("column_ordinal", 1), ("name", "unsafe\nlabel"), ("name", new string('x', 129)), ("user_type_id", 500),
            ("system_type_id", 240), ("max_length", 3), ("is_hidden", true) })
        {
            var old = table.Rows[1][key];
            table.Rows[1][key] = value;
            check(await Read() is { Status: "unavailable", Columns: null }, "drop whole schema on invalid " + key);
            table.Rows[1][key] = old;
        }
    }

    private static async Task Dispatch(Action<bool, string> check)
    {
        const string method = "language.describeOutput";
        using var service = new SqlService(CheckStores.Unprobed());
        var id = service.Register("Server=unused", ServerProfile.Fallback("16.0") with { Contained = true }, "One");
        var request = Sample(id);
        var opens = 0;
        service.Open = (connection, _) =>
        {
            opens++;
            check(new SqlConnectionStringBuilder(connection.ConnectionString) is { Pooling: false, ConnectRetryCount: 0, InitialCatalog: "One" },
                "unpooled isolated connection at exact database");
            throw new InvalidOperationException("private provider failure");
        };
        Task<object> Invoke(object value) => service.DispatchAsync(method, JsonSerializer.SerializeToElement(value, Wire), Wire);
        check(service.Methods.Contains(method) && service.LaneOf(method) == RequestLane.Metadata && Providers.Of(method) is [Providers.SqlServer],
            "description has an independent SQL Server-only metadata method");
        foreach (var invalid in new object[] { request with { Version = 0 }, request with { Database = "" }, request with { SessionId = "bad" },
            request with { Text = new string('x', DescribeOutputRequest.MaxText + 1) }, request with { Text = "SELECT 1\0" },
            request with { BindingRevision = -1 }, request with { Generation = 0 }, request with { SessionId = "00000000-0000-0000-0000-000000000001" }, new { text = "SELECT 1" },
            JsonSerializer.SerializeToNode(request, Wire)!.AsObject().WithSpoof() })
        {
            try { await Invoke(invalid); check(false, "invalid description request accepted"); }
            catch (RequestException error) { check(error.Code == "INVALID_PARAMS", "invalid parameters fail before opening"); }
        }
        foreach (var rejected in new[] { request with { Database = "Two" }, request with { ConnectionId = Id() },
            request with { BindingRevision = 1 }, request with { Text = "SELECT 1; EXEC dbo.run" } })
            check(await Invoke(rejected) is DescribeOutputResult { Status: "unavailable" }, "wrong binding or unsafe input is unavailable");
        check(opens == 0 && await Invoke(request) is DescribeOutputResult { Status: "unavailable", Columns: null } &&
            opens == 1 && service.OpenSessionCount == 0, "provider error is sanitized with no retry or tab session");

        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        service.Open = async (_, token) => { entered.SetResult(); await Task.Delay(Timeout.InfiniteTimeSpan, token); };
        var pending = Invoke(request);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
        check(await Invoke(request) is DescribeOutputResult { Status: "unavailable" }, "refuse overlapping requests in one tab");
        await service.DispatchAsync("language.close", JsonSerializer.SerializeToElement(new { documentId = request.SessionId }), Wire);
        check(await pending.WaitAsync(TimeSpan.FromSeconds(5)) is DescribeOutputResult { Status: "unavailable" },
            "language close cancels isolated work even when no passive binding exists");
    }

    private static async Task QueuedCancellation(Action<bool, string> check)
    {
        using var service = new SqlService(CheckStores.Unprobed());
        var id = service.Register("Server=unused", ServerProfile.Fallback("16.0"), "One");
        var opens = 0;
        service.Open = (_, _) => { opens++; throw new InvalidOperationException("offline"); };
        Task<object> Describe(DescribeOutputRequest request) =>
            service.DispatchAsync("language.describeOutput", JsonSerializer.SerializeToElement(request, Wire), Wire);

        // Simulate another document occupying the diagnostics parser. The gate stays closed
        // until both cancelled requests settle and we have checked the admission limit.
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var release = new ManualResetEventSlim();
        var blocker = TsqlScopeReader.RunOnBackgroundParseThreadAsync(() =>
        {
            entered.SetResult();
            release.Wait();
            return true;
        }, default);
        var watchdog = TimeSpan.FromSeconds(10);
        try
        {
            await entered.Task.WaitAsync(watchdog);
            foreach (var request in new[] { Sample(id), Sample(id) })
            {
                var pending = Describe(request);
                check(!pending.IsCompleted, "admit the description behind another document's parse");
                await service.DispatchAsync("language.close", JsonSerializer.SerializeToElement(new { documentId = request.SessionId }), Wire);
                check(await pending.WaitAsync(watchdog) is DescribeOutputResult { Status: "unavailable" },
                    "closing the document settles its queued description before the parser is released");
            }
            check(await Describe(Sample(id)).WaitAsync(watchdog) is DescribeOutputResult { Status: "unavailable" },
                "cancelled workers still hold both parser reservations until their actual completion");
        }
        finally
        {
            release.Set();
            await blocker.WaitAsync(watchdog);
        }
        await TsqlScopeReader.RunOnBackgroundParseThreadAsync(() => true, default).WaitAsync(watchdog);
        check(opens == 0, "draining cancelled parsers opens no connections");
    }

    private static async Task DocumentBinding(Action<bool, string> check)
    {
        using var service = new SqlService(CheckStores.Unprobed());
        var profile = ServerProfile.Fallback("16.0") with { Contained = false };
        var id = service.Register("Server=unused;Database=One", profile, "One");
        var other = service.Register("Server=unused;Database=One", profile, "One");
        var request = Sample(id, "DECLARE @n int=2;\r\nSELECT N'📦' AS cargo, @n") with { Version = 2 };
        Task<object> Describe(DescribeOutputRequest input) =>
            service.DispatchAsync("language.describeOutput", JsonSerializer.SerializeToElement(input, Wire), Wire);
        Task<object> Bind(DescribeOutputRequest input, object context, string[]? families = null) =>
            service.DispatchAsync("language.queryHints", JsonSerializer.SerializeToElement(new
            {
                requestId = Id(), documentId = input.SessionId, input.Version, input.Text, context, families = families ?? ["outputType"]
            }, Wire), Wire);

        var opens = 0;
        service.Open = (_, _) => { opens++; throw new InvalidOperationException("offline"); };
        var sql = new { providerId = Providers.SqlServer, connectionId = id, database = "One" };
        check(await Bind(request, sql, ["describeSchema"]) is QueryHintResult
            { IsIncomplete: false, Items: [{ DescribeCandidate: true }, { Ordinal: 1 }, { Ordinal: 2 }] } && opens == 0,
            "Describe alone identifies the final projection through passive dispatch without opening a connection");
        foreach (var mismatch in new[]
        {
            request with { Version = 1 }, request with { Text = request.Text.Replace("\r\n", "\n") },
            request with { Text = "SELECT 2" }, request with { Database = "Two" }, request with { ConnectionId = other }
        })
            check(await Describe(mismatch) is DescribeOutputResult { Status: "unavailable" } && opens == 0,
                "reject a stale version, same-version text change or target mismatch before opening");

        var implicitHome = request with { SessionId = Id() };
        await Bind(implicitHome, new { providerId = Providers.SqlServer, connectionId = id });
        check(await Describe(implicitHome with { Database = "Two" }) is DescribeOutputResult { Status: "unavailable" } && opens == 0,
            "the binding's omitted database is its connection home");
        foreach (var providerId in new[] { Providers.BigQuery, Providers.SqlServer })
        {
            var disconnected = Sample(id);
            await Bind(disconnected, new { providerId });
            check(await Describe(disconnected) is DescribeOutputResult { Status: "unavailable" } && opens == 0,
                "a known disconnected or different-dialect document cannot acquire an arbitrary SQL Server target");
        }

        var edited = request with { Version = 3, Text = "SELECT 123" };
        foreach (var valid in new[] { request, implicitHome, edited })
            await Describe(valid with { RequestId = Id() });
        check(opens == 3, "allow an exact full-model fingerprint, connection home and edits newer than passive analysis");

        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        service.Open = async (_, token) => { entered.SetResult(); await Task.Delay(Timeout.InfiniteTimeSpan, token); };
        var pending = Describe(edited with { RequestId = Id() });
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await Bind(edited, sql);
        check(!pending.IsCompleted, "passive analysis of the approved text can run alongside Describe");
        await Bind(edited with { Version = 4, Text = "SELECT 456" }, sql);
        check(await pending.WaitAsync(TimeSpan.FromSeconds(5)) is DescribeOutputResult { Status: "unavailable" },
            "a newer document cancels the old isolated open without blocking foreground binding");
    }

    private static JsonObject WithSpoof(this JsonObject request)
    {
        request["commandText"] = "EXEC dbo.run";
        return request;
    }
}
