using System.Data;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using Microsoft.Data.SqlClient;

namespace Varia.Backend;

/// <summary>Conservative lexical guard for query.parse (SET PARSEONLY ON). SET PARSEONLY is evaluated at parse time by
/// SQL Server, so a batch containing SET PARSEONLY OFF would disable parse-only mode and execute subsequent SQL. Inspect
/// every batch before connecting; strings and nested comments are data.</summary>
internal static class ParseScript
{
    private sealed record Token(string Value, bool Word, int Line, bool Identifier = false);

    public static List<SqlBatch> Parse(string sql, int startLine)
    {
        var batches = SqlScript.Parse(sql, startLine);
        foreach (var batch in batches)
        {
            foreach (var token in Tokens(batch.Sql))
            {
                if ((token.Word || token.Identifier) && token.Value.Equals("PARSEONLY", StringComparison.OrdinalIgnoreCase))
                    throw new RequestException("INVALID_SCRIPT",
                        $"Line {(long)startLine + batch.StartLine + token.Line - 2}: Remove SET PARSEONLY statements before running Parse. No submitted SQL was executed.");
            }
        }
        return batches;
    }

    private static List<Token> Tokens(string sql)
    {
        var tokens = new List<Token>();
        var line = 1;
        void AdvanceLineBreak(ref int index)
        {
            if (sql[index] == '\r')
            {
                index++;
                if (index < sql.Length && sql[index] == '\n') index++;
                line++;
            }
            else if (sql[index] == '\n')
            {
                index++;
                line++;
            }
        }

        for (var i = 0; i < sql.Length;)
        {
            var c = sql[i];
            if (c is '\r' or '\n') { AdvanceLineBreak(ref i); continue; }
            if (char.IsWhiteSpace(c)) { i++; continue; }
            if (c == '-' && i + 1 < sql.Length && sql[i + 1] == '-')
            { while (i < sql.Length && sql[i] is not ('\r' or '\n')) i++; continue; }
            if (c == '/' && i + 1 < sql.Length && sql[i + 1] == '*')
            {
                i += 2;
                var depth = 1;
                while (i < sql.Length && depth > 0)
                {
                    if (sql[i] is '\r' or '\n') AdvanceLineBreak(ref i);
                    else if (i + 1 < sql.Length && sql[i] == '/' && sql[i + 1] == '*') { depth++; i += 2; }
                    else if (i + 1 < sql.Length && sql[i] == '*' && sql[i + 1] == '/') { depth--; i += 2; }
                    else i++;
                }
                continue;
            }
            if (c is '\'' or '"' or '[')
            {
                var tokenLine = line;
                var closing = c == '[' ? ']' : c;
                var value = new StringBuilder();
                i++;
                while (i < sql.Length)
                {
                    if (sql[i] is '\r' or '\n')
                    {
                        var start = i;
                        AdvanceLineBreak(ref i);
                        value.Append(sql, start, i - start);
                        continue;
                    }
                    var next = sql[i++];
                    if (next == closing)
                    {
                        if (i < sql.Length && sql[i] == closing) i++;
                        else break;
                    }
                    value.Append(next);
                }
                tokens.Add(new(value.ToString(), false, tokenLine, c != '\''));
                continue;
            }
            if (char.IsLetterOrDigit(c) || c is '_' or '@' or '#' or '$')
            {
                var tokenLine = line;
                var first = i++;
                while (i < sql.Length && (char.IsLetterOrDigit(sql[i]) || sql[i] is '_' or '@' or '#' or '$')) i++;
                tokens.Add(new(sql[first..i], true, tokenLine));
            }
            else { tokens.Add(new(c.ToString(), false, line)); i++; }
        }
        return tokens;
    }
}

/// <summary>Runs T-SQL syntax checking under SET PARSEONLY ON on an isolated unpooled connection owned by the caller.
/// Never executes DML/DDL or touches the query tab's session.</summary>
internal static class ParseCapture
{
    internal static readonly TimeSpan Budget = TimeSpan.FromSeconds(30);
    internal const string SuccessMessage = "Commands completed successfully.";

    public static async Task<QueryParseResult> ReadAsync(SqlConnection connection, List<SqlBatch> batches, int startLine, string fallbackDatabase, CancellationToken token)
    {
        var watch = Stopwatch.StartNew();
        var messages = new QueryMessages();
        var delivered = new Queue<(int Number, byte State, int Line, string Message)>();
        var gate = new object();
        var raised = 0;
        var batchNumber = 0;
        var completedBatches = 0;
        var failedEarly = false;

        int? SourceLine(SqlError item) => batchNumber > 0 && batchNumber <= batches.Count
            ? QueryMessages.ScriptLine(startLine, batches[batchNumber - 1].StartLine, item.LineNumber, item.Procedure)
            : null;

        string Describe(SqlError item)
        {
            var location = !string.IsNullOrEmpty(item.Procedure) ? "Procedure " + item.Procedure + ", Line " + item.LineNumber
                : batchNumber > 0 && item.LineNumber > 0 ? "Line " + ((long)startLine + batches[batchNumber - 1].StartLine + item.LineNumber - 2)
                : "Line " + item.LineNumber;
            return "Msg " + item.Number + ", Level " + item.Class + ", State " + item.State + ", " + location + "\n" + item.Message;
        }

        void RecordError(string text, int? line)
        {
            messages.Add(text, MessageKind.Error, line);
            lock (gate) raised++;
        }

        bool WasDelivered(SqlError item)
        {
            lock (gate) return delivered.Contains((item.Number, item.State, item.LineNumber, item.Message));
        }

        SqlInfoMessageEventHandler onInfo = (_, e) =>
        {
            foreach (SqlError error in e.Errors)
            {
                if (error.Class <= 10)
                {
                    if (!SqlService.IsContextChange(error)) messages.Add(error.Message, SqlService.InformationalKind(error.Number));
                    continue;
                }
                lock (gate)
                {
                    delivered.Enqueue((error.Number, error.State, error.LineNumber, error.Message));
                    if (delivered.Count > 20) delivered.Dequeue();
                }
                RecordError(Describe(error), SourceLine(error));
            }
        };

        void ReportException(SqlException error)
        {
            var anyError = false;
            foreach (SqlError item in error.Errors)
            {
                if (item.Class <= 10)
                {
                    if (!SqlService.IsContextChange(item)) messages.Add(item.Message, SqlService.InformationalKind(item.Number));
                }
                else
                {
                    anyError = true;
                    if (!WasDelivered(item)) RecordError(Describe(item), SourceLine(item));
                }
            }
            if (!anyError) RecordError(error.Message, null);
        }

        connection.FireInfoMessageEventOnUserErrors = false;
        await RunControlAsync(connection, SqlService.SessionPrologue, token);
        await RunControlAsync(connection, "SET PARSEONLY ON", token);

        connection.InfoMessage += onInfo;
        connection.FireInfoMessageEventOnUserErrors = true;
        try
        {
            for (var b = 0; b < batches.Count; b++)
            {
                token.ThrowIfCancellationRequested();
                batchNumber = b + 1;
                var batch = batches[b];
                await using var command = connection.CreateCommand();
                command.CommandTimeout = 0;
                command.CommandText = batch.Sql;
                using var stop = token.Register(() => Cancel(command));
                token.ThrowIfCancellationRequested();
                try
                {
                    await command.ExecuteNonQueryAsync(CancellationToken.None);
                    if (token.IsCancellationRequested) throw new OperationCanceledException(token);
                    completedBatches++;
                }
                catch (SqlException error) when (!token.IsCancellationRequested)
                {
                    ReportException(error);
                    var continues = connection.State == ConnectionState.Open && error.Errors.Cast<SqlError>().All(item => item.Class < 20);
                    if (!continues) { failedEarly = true; break; }
                    completedBatches++;
                }
                finally
                {
                    if (token.IsCancellationRequested) Cancel(command);
                }
            }
            token.ThrowIfCancellationRequested();
        }
        finally
        {
            connection.InfoMessage -= onInfo;
        }

        watch.Stop();
        var hasErrors = raised > 0 || failedEarly;
        var snapshot = messages.Snapshot();
        if (!hasErrors && snapshot.Count == 0 && !messages.Truncated)
        {
            messages.Add(SuccessMessage, MessageKind.Info);
            snapshot = messages.Snapshot();
        }
        var status = failedEarly ? "failed" : raised > 0 ? "completedWithErrors" : "completed";
        var completedAt = DateTimeOffset.Now.ToString("yyyy-MM-ddTHH:mm:ss.fffffffzzz", CultureInfo.InvariantCulture);
        var database = string.IsNullOrEmpty(connection.Database) ? fallbackDatabase : connection.Database;
        return new QueryParseResult(status, snapshot, messages.Truncated, completedBatches, batches.Count, watch.ElapsedMilliseconds, completedAt, database);
    }

    private static async Task RunControlAsync(SqlConnection connection, string sql, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        command.CommandText = sql;
        using var stop = token.Register(() => Cancel(command));
        token.ThrowIfCancellationRequested();
        try
        {
            await command.ExecuteNonQueryAsync(CancellationToken.None);
            if (token.IsCancellationRequested) throw new OperationCanceledException(token);
        }
        finally
        {
            if (token.IsCancellationRequested) Cancel(command);
        }
    }

    private static void Cancel(SqlCommand command)
    {
        try { command.Cancel(); }
        catch (Exception error) when (error is SqlException or InvalidOperationException or ObjectDisposedException) { }
    }
}
