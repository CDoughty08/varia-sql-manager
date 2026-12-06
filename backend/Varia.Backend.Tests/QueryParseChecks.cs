using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Data.SqlClient;

namespace Varia.Backend.Tests;

internal static class QueryParseChecks
{
    public static async Task RunOfflineAsync(Action<bool, string> check)
    {
        foreach (var sql in new[]
        {
            "SET PARSEONLY OFF\nGO\nSELECT 1",
            "SET /* nested /* x */ */ PARSEONLY OFF",
            "IF 1=0 SET PARSEONLY OFF",
            "SET ANSI_NULLS, PARSEONLY OFF",
            "SET PARSEONLY ON",
            "SET [PARSEONLY] OFF",
            "SET \"PARSEONLY\" OFF",
            "SELECT 1\nGO\nSET PARSEONLY OFF\nGO\nDROP TABLE dbo.T"
        })
        {
            try { ParseScript.Parse(sql, 10); check(false, "parse guard accepted: " + sql); }
            catch (RequestException error) { check(error.Code == "INVALID_SCRIPT" && error.Message.Contains("Line "), "parse guard refuses PARSEONLY with mapped line: " + sql); }
        }

        // Exact token line inside a multi-line batch (with selection startLine and multi-line comments/strings).
        try { ParseScript.Parse("SELECT 1;\n-- comment\nSET PARSEONLY OFF", 10); check(false, "multiline parse guard"); }
        catch (RequestException error) { check(error.Code == "INVALID_SCRIPT" && error.Message.StartsWith("Line 12:", StringComparison.Ordinal), "parse guard maps exact token line inside multi-line batch: " + error.Message); }

        try { ParseScript.Parse("SELECT 'a\nb';\n/* line 3\nline 4 */\nSET PARSEONLY OFF", 5); check(false, "multiline comment/string parse guard"); }
        catch (RequestException error) { check(error.Code == "INVALID_SCRIPT" && error.Message.StartsWith("Line 9:", StringComparison.Ordinal), "parse guard tracks line breaks through strings and block comments: " + error.Message); }

        var safe = ParseScript.Parse("SELECT 'SET PARSEONLY OFF', N'PARSEONLY'; -- SET PARSEONLY OFF\n/* /* nested */ SET PARSEONLY OFF */\nGO 3\nSELECT 2;", 5);
        check(safe.Count == 2 && safe[0].StartLine == 1 && safe[0].RepeatCount == 3 && safe[1].StartLine == 4,
            "parse guard allows PARSEONLY in strings and nested comments and preserves GO batch start lines");

        foreach (var sql in new[] { "SELECT 1\n:r x.sql", "!!dir", "SELECT 1\nGO 0", "SELECT 1\nGO;", "SELECT 'unterminated", "/* unterminated" })
        {
            try { ParseScript.Parse(sql, 7); check(false, "invalid parse script accepted: " + sql); }
            catch (RequestException error) { check(error.Code == "INVALID_SCRIPT" && error.Message.Contains("Line "), "invalid parse script refused with mapped line: " + sql); }
        }

        var wire = new JsonSerializerOptions(JsonSerializerDefaults.Web) { UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow };
        static JsonElement ParseJson(string text) { using var doc = JsonDocument.Parse(text); return doc.RootElement.Clone(); }
        static async Task<string> Code(Func<Task> call)
        {
            try { await call(); return "ok"; }
            catch (RequestException error) { return error.Code; }
            catch (JsonException) { return "INVALID_PARAMS"; }
        }

        using var service = new SqlService();
        var connId = Guid.NewGuid().ToString();
        var sessionId = Guid.NewGuid().ToString();
        var reqId = Guid.NewGuid().ToString();

        var invalidPayloads = new[]
        {
            $$"""{"connectionId":"{{connId}}","sessionId":"{{sessionId}}","requestId":"{{reqId}}","database":"master","sql":"   "}""",
            $$"""{"connectionId":"{{connId}}","sessionId":"{{sessionId}}","requestId":"{{reqId}}","database":"master","sql":"SELECT 1","startLine":0}""",
            $$"""{"connectionId":"{{connId}}","sessionId":"{{sessionId}}","requestId":"{{reqId}}","database":"master","sql":"SELECT 1","startLine":1000001}""",
            $$"""{"connectionId":"not-a-guid","sessionId":"{{sessionId}}","requestId":"{{reqId}}","database":"master","sql":"SELECT 1"}""",
            $$"""{"connectionId":"{{connId}}","sessionId":"not-a-guid","requestId":"{{reqId}}","database":"master","sql":"SELECT 1"}""",
            $$"""{"connectionId":"{{connId}}","sessionId":"{{sessionId}}","requestId":"not-a-guid","database":"master","sql":"SELECT 1"}""",
            $$"""{"connectionId":"{{connId}}","sessionId":"{{sessionId}}","requestId":"{{reqId}}","database":"   ","sql":"SELECT 1"}""",
            $$"""{"connectionId":"{{connId}}","sessionId":"{{sessionId}}","requestId":"{{reqId}}","database":"{{new string('a', 129)}}","sql":"SELECT 1"}""",
            $$"""{"connectionId":"{{connId}}","sessionId":"{{sessionId}}","requestId":"{{reqId}}","database":"master","sql":"SELECT 1","extra":true}"""
        };
        foreach (var payload in invalidPayloads)
        {
            var code = await Code(() => service.DispatchAsync("query.parse", ParseJson(payload), wire));
            check(code == "INVALID_PARAMS", $"query.parse rejects malformed payload ({code})");
        }

        var oversize = JsonSerializer.SerializeToElement(new QueryParseArgs(connId, sessionId, reqId, "master", new string('a', 1_000_001)), wire);
        check(await Code(() => service.DispatchAsync("query.parse", oversize, wire)) == "INVALID_PARAMS", "query.parse rejects scripts over 1,000,000 characters");

        var valid = JsonSerializer.SerializeToElement(new QueryParseArgs(connId, sessionId, reqId, "master", "SELECT 1"), wire);
        check(await Code(() => service.DispatchAsync("query.parse", valid, wire)) == "NOT_CONNECTED", "query.parse rejects an unknown connection id");

        var earlyId = Guid.NewGuid().ToString();
        await service.DispatchAsync("query.cancel", JsonSerializer.SerializeToElement(new CancelArgs(earlyId), wire), wire);
        var early = JsonSerializer.SerializeToElement(new QueryParseArgs(connId, sessionId, earlyId, "master", "SELECT 1"), wire);
        check(await Code(() => service.DispatchAsync("query.parse", early, wire)) == "CANCELLED", "early query.cancel cancels query.parse before opening a connection");

        service.ConnectionProvider = id => id == connId ? Providers.BigQuery : Providers.SqlServer;
        check(await Code(() => service.DispatchAsync("query.parse", valid, wire)) == "UNSUPPORTED_PROVIDER", "query.parse refuses BigQuery connection handles");
    }

    public static async Task RunLiveAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, JsonSerializerOptions json)
    {
        var session = Guid.NewGuid().ToString();
        var guardTable = "##VariaParse_" + Guid.NewGuid().ToString("N");
        Task<object> Call(string method, object args) => service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, json), json);
        async Task<QueryResult> RunSql(string sql) => (QueryResult)await Call("query.execute", new QueryArgs(info.Id, session, "tempdb", sql, Guid.NewGuid().ToString(), 100, 15));
        async Task<QueryParseResult> ParseSql(string sql, string database = "tempdb", string? requestId = null, int startLine = 1) =>
            (QueryParseResult)await Call("query.parse", new QueryParseArgs(info.Id, session, requestId ?? Guid.NewGuid().ToString(), database, sql, startLine));

        try
        {
            var before = await RunSql($"CREATE TABLE #parse_existing(n int); INSERT #parse_existing VALUES(42); SET ARITHABORT OFF; SET TEXTSIZE 1234; CREATE TABLE {guardTable}(n int); INSERT {guardTable} VALUES(1); BEGIN TRAN;");
            check(before.Status == "completed" && before.Spid is > 0, "parse live setup opened tab session with open transaction");

            var ok = await ParseSql("SELECT 1;\nGO 3\nSELECT 2;", database: "tempdb");
            check(ok.Status == "completed" && ok.Database == "tempdb" && ok.CompletedBatches == 2 && ok.TotalBatches == 2
                && ok.Messages is [{ Kind: QueryMessages.Info, Text: ParseCapture.SuccessMessage }] && !string.IsNullOrEmpty(ok.CompletedAt),
                "valid multi-batch script parses once per distinct batch in the selected database and returns Commands completed successfully.");

            var commentsOnly = await ParseSql("-- comment only\nGO\n/* block comment */", database: "master");
            check(commentsOnly.Status == "completed" && commentsOnly.Database == "master" && commentsOnly.TotalBatches == 0
                && commentsOnly.Messages is [{ Kind: QueryMessages.Info, Text: ParseCapture.SuccessMessage }],
                "comment-only script parses cleanly and honors database switch to master");

            // Selection starts at line 10: batch 1 has error on line 2 (10 + 1 + 2 - 2 = 11), batch 2 starts at batch line 4 and has error on line 2 (10 + 4 + 2 - 2 = 14).
            var multiError = await ParseSql("SELECT\nFROM\nGO\nSELECT 1;\nSELECT FROM;", startLine: 10);
            check(multiError.Status == "completedWithErrors" && multiError.CompletedBatches == 2 && multiError.TotalBatches == 2
                && multiError.Messages.Count >= 2
                && multiError.Messages[0].Kind == QueryMessages.Error && multiError.Messages[0].Line == 11 && multiError.Messages[0].Text.Contains("Line 11")
                && multiError.Messages[1].Kind == QueryMessages.Error && multiError.Messages[1].Line == 14 && multiError.Messages[1].Text.Contains("Line 14")
                && multiError.Messages.All(m => m.Text != ParseCapture.SuccessMessage),
                "syntax errors across GO batches map lines with startLine + batch.StartLine + errorLine - 2 and omit success line");

            // Non-mutation: DML, DDL, transaction commands, and dynamic SET PARSEONLY OFF never execute under PARSEONLY.
            var nonMutating = await ParseSql($"EXEC(N'SET PARSEONLY OFF; INSERT {guardTable} VALUES(99);');\nGO\nINSERT {guardTable} VALUES(2); UPDATE {guardTable} SET n=9; DELETE FROM {guardTable}; DROP TABLE {guardTable}; BEGIN TRAN; COMMIT;");
            check(nonMutating.Status == "completed", "DML, DDL, transaction and dynamic SQL parse cleanly without executing");

            try
            {
                await ParseSql($"SELECT 1;\nGO\nSET PARSEONLY OFF\nGO\nDROP TABLE {guardTable};");
                check(false, "SET PARSEONLY OFF refused");
            }
            catch (RequestException error)
            {
                check(error.Code == "INVALID_SCRIPT", "SET PARSEONLY OFF is refused before reaching SQL Server");
            }

            // Tab session (SPID, open transaction, SET options, temp table) and guardTable remain completely untouched.
            var after = await RunSql($"SELECT @@SPID, @@TRANCOUNT, CONVERT(int, SESSIONPROPERTY('ARITHABORT')), @@TEXTSIZE, n FROM #parse_existing; SELECT n FROM {guardTable};");
            check(after.Status == "completed" && after.Spid == before.Spid && after.ResultSets.Count == 2
                && LiveResultChecks.RowsOf(service.Results, after.ResultSets[0])[0].SequenceEqual([before.Spid.ToString(), "1", "0", "1234", "42"])
                && LiveResultChecks.RowsOf(service.Results, after.ResultSets[1]).Select(row => row[0]).SequenceEqual(["1"]),
                "query.parse never mutates data and never pollutes the tab session SPID, transaction, SET options or temp tables");

            // Gate saturation (4 slots), cancellation, and disposal of unpooled parse connections.
            var opened = new List<SqlConnection>();
            var allFour = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var hold = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var normalOpen = service.Open;
            service.Open = async (connection, token) =>
            {
                await normalOpen(connection, token);
                lock (opened) { opened.Add(connection); if (opened.Count == 4) allFour.TrySetResult(); }
                await hold.Task.WaitAsync(token);
            };
            var reqIds = Enumerable.Range(0, 4).Select(_ => Guid.NewGuid().ToString()).ToArray();
            var tabIds = Enumerable.Range(0, 4).Select(_ => Guid.NewGuid().ToString()).ToArray();
            var pending = reqIds.Select((id, idx) => Call("query.parse", new QueryParseArgs(info.Id, tabIds[idx], id, "master", "SELECT 1;"))).ToArray();
            try
            {
                await allFour.Task.WaitAsync(TimeSpan.FromSeconds(30));
                try
                {
                    await Call("query.parse", new QueryParseArgs(info.Id, Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), "master", "SELECT 1;"));
                    check(false, "fifth concurrent parse refused with BUSY");
                }
                catch (RequestException error)
                {
                    check(error.Code == "BUSY", "fifth concurrent parse fails fast with BUSY");
                }
                foreach (var id in reqIds) await Call("query.cancel", new CancelArgs(id));
                foreach (var task in pending)
                {
                    try { await task; check(false, "held parse cancelled"); }
                    catch (RequestException error) { check(error.Code == "CANCELLED", "held parse settles with CANCELLED"); }
                }
                check(opened.All(c => c.State == System.Data.ConnectionState.Closed), "cancelled parse disposes all unpooled connections");
            }
            finally
            {
                hold.TrySetResult();
                service.Open = normalOpen;
                foreach (var id in reqIds) await Call("query.cancel", new CancelArgs(id));
                foreach (var task in pending) try { await task; } catch (RequestException) { }
            }

            var afterRelease = await ParseSql("SELECT 1;");
            check(afterRelease.Status == "completed", "subsequent parse succeeds after gate slots are released");
        }
        finally
        {
            await RunSql($"IF @@TRANCOUNT > 0 ROLLBACK; DROP TABLE IF EXISTS {guardTable};");
            await Call("query.session.close", new SessionArgs(session));
        }
    }
}
