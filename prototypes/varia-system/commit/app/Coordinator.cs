using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using Microsoft.Data.Sqlite;

/// <summary>The part of the server that gives permission to commit. It runs as a process of its own, so that it can die at a named
/// place, and keeps everything it must remember in one SQLite file.</summary>
sealed class Coordinator
{
    private readonly SqliteConnection _store;
    private readonly Lock _gate = new();
    private readonly TimeSpan _contactLimit;
    private readonly string? _mistake;
    private readonly Dictionary<string, long> _lastContact = [];
    private string? _dieAt;

    private Coordinator(string file, TimeSpan contactLimit, string? mistake)
    {
        SQLitePCL.Batteries_V2.Init();
        (_contactLimit, _mistake) = (contactLimit, mistake);
        _store = new SqliteConnection($"Data Source={file};Pooling=False");
        _store.Open();
        // FULL: a commit returns only once the file is safe on the disk.
        Execute("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
        Execute("""
            CREATE TABLE IF NOT EXISTS attempt (
              id TEXT PRIMARY KEY, step TEXT NOT NULL, process TEXT NOT NULL, state TEXT NOT NULL, decision TEXT NOT NULL DEFAULT 'None',
              saves INTEGER NOT NULL DEFAULT 0, permitted INTEGER NOT NULL DEFAULT 0, alwaysPerson INTEGER NOT NULL DEFAULT 0,
              old TEXT, reported TEXT, why TEXT, alert TEXT, moved INTEGER NOT NULL DEFAULT 0);
            CREATE INDEX IF NOT EXISTS attempt_step ON attempt (step);
            """);
        // Time without a coordinator does not count towards the limit, so every running attempt starts again from now.
        using var running = Command("SELECT id FROM attempt WHERE state IN ('InProgress', 'MayCommit')");
        using var reader = running.ExecuteReader();
        while (reader.Read()) _lastContact[reader.GetString(0)] = Stopwatch.GetTimestamp();
    }

    /// <summary>coordinator [address] [file] [contact limit in ms] [mistake]. Prints its port, then answers until it is killed.</summary>
    public static async Task RunAsync(string[] args)
    {
        var coordinator = new Coordinator(args[1], TimeSpan.FromMilliseconds(int.Parse(args[2])), args.ElementAtOrDefault(3));
        var listener = new TcpListener(IPAddress.Parse(args[0]), 0);
        listener.Start(512);
        Console.WriteLine(((IPEndPoint)listener.LocalEndpoint).Port);
        _ = Task.Run(coordinator.CloseSilentAttemptsAsync);
        while (true)
        {
            var client = await listener.AcceptTcpClientAsync();
            _ = Task.Run(() => coordinator.ServeAsync(client));
        }
    }

    private async Task ServeAsync(TcpClient client)
    {
        try
        {
            using (client)
            {
                client.NoDelay = true;
                var stream = client.GetStream();
                using var reader = new StreamReader(stream, Encoding.UTF8);
                while (await reader.ReadLineAsync() is { } line)
                {
                    var request = Json.Read<Request>(line);
                    void Send(Reply reply) => stream.Write(Encoding.UTF8.GetBytes(Json.Write(reply) + "\n"));
                    lock (_gate)
                    {
                        if (request.Attempt is not null && _lastContact.ContainsKey(request.Attempt) && request.Op is "alive" or "may commit") _lastContact[request.Attempt!] = Stopwatch.GetTimestamp();
                        if (_mistake == "answers first" && request.Op == "may commit")
                        {
                            Send(new Reply(Read(request.Attempt!) is { Running: true }));
                            DieIf("may commit, between");
                            MayCommit(request);
                            continue;
                        }
                        DieIf($"{request.Op}, before");
                        var reply = Answer(request);
                        DieIf($"{request.Op}, between");
                        Send(reply);
                    }
                }
            }
        }
        catch (Exception error) when (error is IOException or SocketException) { }
    }

    private void DieIf(string place)
    {
        if (_dieAt == place) Process.GetCurrentProcess().Kill();
    }

    private Reply Answer(Request request) => request.Op switch
    {
        "begin" => Begin(request),
        "alive" => new Reply(true),
        "may commit" => MayCommit(request),
        "result" => Result(request),
        "died" => Died(request),
        "settle" => Settle(request),
        "moved" => Moved(request),
        "read" => new Reply(true, Attempt: Read(request.Attempt!)),
        "die at" => DieAt(request.At!),
        _ => new Reply(false, "unknown request")
    };

    private Reply DieAt(string place) { _dieAt = place; return new Reply(true); }

    /// <summary>A new attempt starts only after the one before it has failed, been closed or been settled.</summary>
    private Reply Begin(Request request)
    {
        int begun = Execute("""
            INSERT INTO attempt (id, step, process, state) SELECT $id, $step, $process, 'InProgress'
            WHERE NOT EXISTS (SELECT * FROM attempt WHERE step = $step
              AND NOT (state IN ('Failed', 'Closed') OR state = 'Unknown' AND decision IN ('NotLoaded', 'RunAgain')))
            """, ("$id", request.Attempt), ("$step", request.Step), ("$process", request.Process));
        if (begun == 1) _lastContact[request.Attempt!] = Stopwatch.GetTimestamp();
        return new Reply(begun == 1, "an attempt before this one is not over");
    }

    /// <summary>One statement saves "may commit" for this attempt and this process, or changes nothing. A second question of the same
    /// process saves again, and only then is it answered.</summary>
    private Reply MayCommit(Request request)
    {
        string open = _mistake == "permits closed" ? "" : "AND process = $process AND state IN ('InProgress', 'MayCommit')";
        int saved = Execute($"UPDATE attempt SET state = 'MayCommit', permitted = 1, saves = saves + 1, old = $old WHERE id = $id {open}",
            ("$id", request.Attempt), ("$process", request.Process), ("$old", request.Old is null ? null : Json.Write(request.Old)));
        return saved == 1 ? new Reply(true) : new Reply(false, "this attempt is closed, or belongs to another process");
    }

    private Reply Result(Request request)
    {
        var attempt = Read(request.Attempt!)!;
        if (attempt.Process != request.Process) return new Reply(false, "this attempt belongs to another process");
        var reported = request.Outcome!.Value;
        bool open = attempt.Running || attempt.State == State.Unknown && attempt.Decision == Decision.None;
        // A copy may have taken over since, and then it says nothing about that one. So it stays Unknown until somebody has looked at the target.
        bool late = attempt.State == State.Unknown && _mistake != "counts a late result";
        State? next = reported switch
        {
            Outcome.Committed when open && attempt.Permitted && !late => State.Committed,
            Outcome.Failed when open => State.Failed,
            Outcome.NoAnswer or Outcome.Ended when attempt.Running => State.Unknown,
            _ => null
        };
        // What was decided before the old worker came back may be wrong. A second report of the same result is not news.
        string? alert = next is not null || attempt.Reported == reported.ToString() ? null : reported switch
        {
            Outcome.Committed when open && late => attempt.Moved ? "committed on the old server, and another one answers now" : null,
            Outcome.Committed when attempt.State != State.Committed && attempt.Decision != Decision.Loaded => "committed, although it was decided otherwise",
            Outcome.Failed when attempt.State == State.Committed || attempt.Decision == Decision.Loaded => "failed, although it was decided otherwise",
            // The SQL can have written rows after somebody looked, so "not loaded" is no longer sure.
            Outcome.Ended when attempt.State == State.Closed || attempt.Decision is Decision.NotLoaded or Decision.RunAgain => "its SQL ended the transaction, although the attempt is closed or was settled",
            _ => null
        };
        Execute("""
            UPDATE attempt SET state = coalesce($state, state), reported = $reported, old = coalesce(old, $old), why = coalesce($why, why), alert = coalesce(alert, $alert),
              alwaysPerson = max(alwaysPerson, $ended) WHERE id = $id
            """, ("$id", attempt.Id), ("$state", next?.ToString()), ("$reported", reported.ToString()), ("$old", request.Old is null ? null : Json.Write(request.Old)), ("$why", request.Why), ("$alert", alert), ("$ended", reported == Outcome.Ended ? 1 : 0));
        return new Reply(true);
    }

    /// <summary>The process beside the worker saw it end. Without the note that a commit was about to be sent, nothing was sent.</summary>
    private Reply Died(Request request)
    {
        Execute("UPDATE attempt SET state = CASE WHEN $noted = 1 AND state = 'MayCommit' THEN 'Unknown' ELSE 'Closed' END, why = $why WHERE id = $id AND state IN ('InProgress', 'MayCommit')",
            ("$id", request.Attempt), ("$noted", request.Noted ? 1 : 0), ("$why", request.Noted ? "the process died after it noted that it was sending" : "the process died and had sent nothing"));
        return new Reply(true);
    }

    private Reply Settle(Request request)
    {
        int settled = Execute("UPDATE attempt SET decision = $decision, why = $why WHERE id = $id AND state = 'Unknown' AND decision = 'None' AND (moved = 1 OR $decision = 'Loaded' OR reported IS NOT 'Committed')",
            ("$id", request.Attempt), ("$decision", request.Decision.ToString()), ("$why", request.Why));
        return new Reply(settled == 1, "nothing to settle, or a result has come");
    }

    /// <summary>Somebody looked at the target and found that it is not the one that the old transaction ran on. Then "committed" is no answer for this one, and since
    /// the old server did commit it, only a person may decide.</summary>
    private Reply Moved(Request request) => new(Execute("""
        UPDATE attempt SET moved = 1, state = 'Unknown', alwaysPerson = CASE state WHEN 'Committed' THEN 1 ELSE alwaysPerson END,
          alert = CASE WHEN reported = 'Committed' THEN coalesce(alert, 'committed on the old server, and another one answers now') ELSE alert END
        WHERE id = $id AND state IN ('Unknown', 'Committed')
        """, ("$id", request.Attempt)) == 1);

    private async Task CloseSilentAttemptsAsync()
    {
        while (true)
        {
            await Task.Delay(50);
            lock (_gate)
            {
                foreach (var (id, last) in _lastContact.ToArray())
                {
                    if (Read(id) is not { Running: true }) _lastContact.Remove(id);
                    else if (Stopwatch.GetElapsedTime(last) > _contactLimit)
                        Execute("UPDATE attempt SET state = CASE state WHEN 'MayCommit' THEN 'Unknown' ELSE 'Closed' END, why = 'contact lost' WHERE id = $id", ("$id", id));
                }
            }
        }
    }

    private Attempt? Read(string id)
    {
        using var command = Command("SELECT id, step, process, state, decision, saves, permitted, alwaysPerson, old, reported, why, alert, moved FROM attempt WHERE id = $id", ("$id", id));
        using var row = command.ExecuteReader();
        if (!row.Read()) return null;
        string? Text(int column) => row.IsDBNull(column) ? null : row.GetString(column);
        return new Attempt(row.GetString(0), row.GetString(1), row.GetString(2), Enum.Parse<State>(row.GetString(3)), Enum.Parse<Decision>(row.GetString(4)),
            row.GetInt32(5), row.GetInt32(6) == 1, row.GetInt32(7) == 1, Text(8) is { } old ? Json.Read<OldTransaction>(old) : null, Text(9), Text(10), Text(11), row.GetInt32(12) == 1);
    }

    private int Execute(string sql, params (string Name, object? Value)[] values)
    {
        using var command = Command(sql, values);
        return command.ExecuteNonQuery();
    }

    private SqliteCommand Command(string sql, params (string Name, object? Value)[] values)
    {
        var command = _store.CreateCommand();
        command.CommandText = sql;
        foreach (var (name, value) in values) command.Parameters.AddWithValue(name, value ?? DBNull.Value);
        return command;
    }
}
