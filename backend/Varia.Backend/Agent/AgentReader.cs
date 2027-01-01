using System.Data;
using Microsoft.Data.SqlClient;
using Varia.Backend.Live;

namespace Varia.Backend.Agent;

/// <summary>What one Agent read statement returned: its declared columns' values, row by row, and whether more rows were
/// there than its cap (the rest were cancelled, not read).</summary>
internal sealed record AgentResult(IReadOnlyList<string> Columns, List<object?[]> Rows, bool Truncated)
{
    public int Index(string column)
    {
        for (var at = 0; at < Columns.Count; at++) if (Columns[at] == column) return at;
        return -1;
    }

    public object? Value(object?[] row, string column) => Index(column) is var at and >= 0 ? row[at] : throw new InvalidOperationException("The Agent statement does not declare that column.");
}

/// <summary>A statement's failure as a value: the live error code (PERMISSION_DENIED, NOT_SUPPORTED, AGENT_DISABLED, …), the
/// first error's number and a sentence that names no Agent object.</summary>
internal sealed record AgentReadError(string Statement, string Code, int Number, string Message);

/// <summary>Runs Agent read statements (<see cref="AgentSql"/>) one at a time on the caller's connection, as ActivityReader runs
/// the Activity Monitor's: each fails alone, as a value, so a refused read (a role below Operator reading alerts, error logs
/// below sysadmin) or one this server lacks leaves the others' results; error 15281 (Agent XPs off) is AGENT_DISABLED. A
/// lost connection or a timeout is thrown, since nothing more can run on it. Each statement reads at most its cap plus one
/// row and cancels the rest, so a full result says it was truncated. It runs only <see cref="AgentSql.All"/>, every one of
/// which the offline lint checks. Nothing is logged. Not wired to a method yet (AG-0b).</summary>
internal sealed class AgentReader(AgentCatalog? catalog = null)
{
    public const string DisabledMessage = "SQL Server Agent's extended procedures are off (Agent XPs): SQL Server Agent is stopped or disabled on this server.";
    public const string RefusedMessage = "This login may not read this part of SQL Server Agent.";
    public const string MissingMessage = "This server's SQL Server Agent does not offer this read.";
    public const string GoneMessage = "This SQL Server Agent object no longer exists.";
    public const string FailedMessage = "SQL Server could not complete this SQL Server Agent read.";

    private readonly AgentCatalog catalog = catalog ?? AgentCatalog.Current;

    /// <summary>Runs a statement in place of the server, with its parameter values and its row cap (offline checks only).</summary>
    internal Func<AgentStatement, IReadOnlyDictionary<string, object?>, int, Task<AgentResult>>? TestRun { get; init; }
    /// <summary>As <see cref="TestRun"/>, with the read's token (offline checks of which token a read runs on).</summary>
    internal Func<AgentStatement, CancellationToken, Task<AgentResult>>? TestRunUntil { get; init; }

    /// <summary>Runs the statements in order, each after <paramref name="prologue"/> (null for a describe, whose prologue ran as
    /// its own command), and returns what each read or why it failed. <paramref name="maxRows"/> narrows each statement's row cap when given.</summary>
    public async Task<(Dictionary<string, AgentResult> Results, List<AgentReadError> Errors)> ReadAsync(SqlConnection? connection, string? prologue, IReadOnlyList<AgentStatement> statements,
        Func<AgentStatement, AgentParameter, object?> values, CancellationToken token, int? maxRows = null)
    {
        var results = new Dictionary<string, AgentResult>(StringComparer.Ordinal);
        var errors = new List<AgentReadError>();
        foreach (var statement in statements)
        {
            if (!AgentSql.Known(statement)) throw new RequestException("BACKEND_ERROR", "An Agent read ran a statement the lint never checked.");
            if (!AgentSql.Callers.Any(caller => caller.Prologue == prologue)) throw new RequestException("BACKEND_ERROR", "An Agent read ran after a prologue the lint never checked.");
            var cap = maxRows is { } limit ? Math.Max(0, Math.Min((int)catalog.Limit(statement.Cap), limit)) : (int)catalog.Limit(statement.Cap);
            var arguments = statement.Parameters.ToDictionary(parameter => parameter.Name, parameter => values(statement, parameter), StringComparer.Ordinal);
            // SqlClient cuts a longer string to the parameter's size without a word; a bound input is refused instead.
            if (statement.Parameters.Any(parameter => parameter.Size > 0 && arguments[parameter.Name] is string text && text.Length > parameter.Size))
                throw new RequestException("INVALID_PARAMS", "An Agent read's text is longer than its limit.");
            try
            {
                results[statement.Id] = TestRun is { } run ? await run(statement, arguments, cap).ConfigureAwait(false)
                    : TestRunUntil is { } until ? await until(statement, token).ConfigureAwait(false)
                    : await RunAsync(connection ?? throw new InvalidOperationException("An Agent read needs a connection."), prologue, statement, arguments, cap, token).ConfigureAwait(false);
            }
            catch (AgentShapeException error)
            {
                errors.Add(new(statement.Id, error.Code, 0, error.Message));
            }
            catch (SqlException error) when (!token.IsCancellationRequested)
            {
                var value = Classify(statement, error);
                if (LiveErrors.Breaks(value.Code) || value.Code == "LOGIN_FAILED") throw;
                errors.Add(value);
            }
        }
        return (results, errors);
    }

    /// <summary>A statement's SqlException as a value. 15281 is Agent XPs off; 2812 a procedure this server lacks; 14262 an id that no longer
    /// exists (NOT_FOUND, whose msdb text quotes the id); 229 (EXECUTE denied), 916 (no msdb access) and the live layer's refusals are PERMISSION_DENIED; anything else keeps the live classification.</summary>
    public static AgentReadError Classify(AgentStatement statement, SqlException error)
    {
        var first = error.Errors.Cast<SqlError>().FirstOrDefault(item => item.Class > 10) ?? (error.Errors.Count > 0 ? error.Errors[0] : null);
        var number = first?.Number ?? error.Number;
        var code = number switch
        {
            15281 => "AGENT_DISABLED",
            2812 => "NOT_SUPPORTED",
            229 or 916 => "PERMISSION_DENIED",
            14262 => "NOT_FOUND",
            _ => LiveErrors.Classify(number, first?.Class ?? error.Class)
        };
        var message = code switch
        {
            "AGENT_DISABLED" => DisabledMessage,
            "PERMISSION_DENIED" => RefusedMessage,
            "NOT_SUPPORTED" => MissingMessage,
            "NOT_FOUND" => GoneMessage,
            // msdb's texts quote their arguments (ids, names), so a plain failure keeps its number and a fixed sentence.
            "SQL_ERROR" => FailedMessage,
            _ => LiveErrors.From(statement.Id, error).Message
        };
        return new(statement.Id, code, number, message);
    }

    // xp_readerrorlog returns no columns for an empty archive or an unmatched filter. Enumeration
    // is different: xp_enumerrorlogs 2 can return no columns when Agent logs are unavailable.
    internal static AgentResult NoResultSet(AgentStatement statement) =>
        statement == AgentSql.ServerErrorLog || statement == AgentSql.ErrorLog
            ? new AgentResult(statement.Columns, [], false)
            : throw new AgentShapeException("NOT_SUPPORTED", MissingMessage);

    /// <summary>Runs one statement and reads its first result set's declared columns, at most <paramref name="cap"/> + 1 rows;
    /// an unexpected absent result set (NOT_SUPPORTED) or a missing column (BACKEND_ERROR) fails that statement alone, so one server's other shape
    /// does not stop the rest.</summary>
    private static async Task<AgentResult> RunAsync(SqlConnection connection, string? prologue, AgentStatement statement, IReadOnlyDictionary<string, object?> arguments, int cap, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        command.CommandTimeout = 0;
        command.CommandText = (prologue ?? "") + statement.Text;
        foreach (var parameter in statement.Parameters)
            command.Parameters.Add(new SqlParameter(parameter.Name, parameter.Type) { Value = arguments[parameter.Name] ?? DBNull.Value, Size = parameter.Size });
        await using var reader = await command.ExecuteReaderAsync(statement.TextChars is null ? CommandBehavior.Default : CommandBehavior.SequentialAccess, token).ConfigureAwait(false);
        if (reader.FieldCount == 0) return NoResultSet(statement);
        var ordinals = new int[statement.Columns.Count];
        for (var at = 0; at < ordinals.Length; at++)
        {
            ordinals[at] = -1;
            for (var field = 0; field < reader.FieldCount; field++) if (reader.GetName(field) == statement.Columns[at]) ordinals[at] = field;
            // Only the server's own column names are named: an msdb or master procedure's result shape, never data.
            if (ordinals[at] < 0)
            {
                var returned = string.Join(", ", Enumerable.Range(0, reader.FieldCount).Select(reader.GetName));
                // Disposing an open reader drains it; cancelling first stops the server sending a long log or history.
                TryCancel(command);
                throw new AgentShapeException("BACKEND_ERROR", "The Agent read " + statement.Id + " returned the columns " + returned + " without " + statement.Columns[at] + ".");
            }
        }
        var rows = new List<object?[]>();
        var truncated = false;
        while (await reader.ReadAsync(token).ConfigureAwait(false))
        {
            if (rows.Count == cap)
            {
                truncated = true;
                // The rest is not read: the server stops sending, and disposing the reader drains nothing.
                TryCancel(command);
                break;
            }
            var row = new object?[ordinals.Length];
            if (statement.TextChars is not { } chars)
                for (var at = 0; at < ordinals.Length; at++) row[at] = reader.IsDBNull(ordinals[at]) ? null : reader.GetValue(ordinals[at]);
            else
                // Sequential access reads each field once, in field order; a text field keeps at most chars + 1 characters.
                foreach (var at in Enumerable.Range(0, ordinals.Length).OrderBy(at => ordinals[at]))
                    row[at] = reader.IsDBNull(ordinals[at]) ? null : reader.GetFieldType(ordinals[at]) == typeof(string) ? await ReadTextAsync(reader, ordinals[at], chars + 1, token).ConfigureAwait(false) : reader.GetValue(ordinals[at]);
            rows.Add(row);
        }
        return new(statement.Columns, rows, truncated);
    }

    private static async Task<string> ReadTextAsync(SqlDataReader reader, int ordinal, int limit, CancellationToken token)
    {
        using var text = reader.GetTextReader(ordinal);
        var buffer = new char[Math.Min(limit, 8_192)];
        var kept = new System.Text.StringBuilder();
        while (kept.Length < limit)
        {
            var read = await text.ReadAsync(buffer.AsMemory(0, Math.Min(buffer.Length, limit - kept.Length)), token).ConfigureAwait(false);
            if (read == 0) break;
            kept.Append(buffer, 0, read);
        }
        return kept.ToString();
    }

    /// <summary>Best effort, as elsewhere: a cancel that fails leaves the reader to drain, and the read's result stands.</summary>
    private static void TryCancel(SqlCommand command)
    {
        try { command.Cancel(); } catch (Exception error) when (error is InvalidOperationException or SqlException) { /* Best effort. */ }
    }
}

/// <summary>A statement answered without a result set (NOT_SUPPORTED) or without a declared column (BACKEND_ERROR): a server
/// whose procedure answers in another shape.</summary>
internal sealed class AgentShapeException(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
}
