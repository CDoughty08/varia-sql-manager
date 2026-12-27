using System.Text.Json;

namespace Varia.Proof.Stop;

/// <summary>Mistakes on purpose, which the test must notice.</summary>
public enum Mistake { None, StopAlsoEndsCleanup, SecondStopEndsCleanup }

/// <summary>
/// What one execution knows about its Stop, its cleanups and unknown results. It is saved beside the progress, because
/// another process may have to go on with it: the file "stop" says why it was stopped, and "journal" has the rest.
/// </summary>
public sealed class StopRun : IDisposable
{
    private readonly Lock key = new();
    private readonly string folder;
    private readonly TimeSpan allowance;
    private readonly Mistake mistake;
    private readonly FileStream journal;
    private readonly Dictionary<string, StopScope> cleanups = [];
    private readonly StopJournal before;
    private readonly Dictionary<string, string> owed;
    private readonly HashSet<string> unknown;
    private bool closed;

    /// <param name="allowance">The time that each cleanup has after a Stop.</param>
    public StopRun(string folder, TimeSpan allowance, Mistake mistake = Mistake.None)
    {
        (this.folder, this.allowance, this.mistake) = (folder, allowance, mistake);
        before = StopJournal.Read(folder);
        (owed, unknown) = (new(before.Owed), [.. before.Unknown]);
        journal = new FileStream(Path.Combine(folder, "journal"), FileMode.Append, FileAccess.Write, FileShare.ReadWrite, bufferSize: 0);
        // The start of the line ends one that was cut off when the process before was ended.
        if (before.Began is null) Write("began", DateTimeOffset.UtcNow.ToString("O"));
        else
        {
            journal.Write("\n"u8);
            Write("next process");
        }
        Work = new(this, "");
        if (SavedStop(folder) is { } why) Work.Trip(why);
    }

    public StopScope Work { get; }
    /// <summary>Cleanups of Functions that began to be needed and did not run to their end.</summary>
    public IReadOnlyList<string> Owed { get { lock (key) return [.. owed.Values.Order(StringComparer.Ordinal)]; } }
    public IReadOnlyList<string> Unknown { get { lock (key) return [.. unknown.Order(StringComparer.Ordinal)]; } }

    /// <summary>Stop, cancel and a time limit all do this. Only the first one counts.</summary>
    public void Stop(string why)
    {
        lock (key)
        {
            // An alarm can come after the end.
            if (closed) return;
            if (Work.Why is not null)
            {
                if (mistake == Mistake.SecondStopEndsCleanup) foreach (StopScope cleanup in cleanups.Values) cleanup.Trip(why);
                return;
            }
            // Saved first. Otherwise a new process would not know of it and would go on with the work.
            why = SaveStop(folder, why);
            Work.Trip(why);
            foreach (StopScope cleanup in cleanups.Values) StartClock(cleanup);
        }
    }

    /// <summary>Stops the execution when it has taken this long, counted from its first start.</summary>
    public void Limit(TimeSpan limit)
    {
        DateTimeOffset began = before.Began ?? DateTimeOffset.UtcNow;
        Alarm.After(began + limit - DateTimeOffset.UtcNow, () => Stop("The time limit was reached."));
    }

    // ---- Cleanups ----

    public StopScope BeginCleanup() => Cleanup(Guid.NewGuid().ToString("N"));
    /// <param name="from">Where the code is that begins it, if the cleanup is counted.</param>
    internal StopScope BeginCleanup(StopSign.Place? from) => Cleanup(Guid.NewGuid().ToString("N"), from);

    /// <summary>The work, or the cleanup with this id, which may have begun in a process before this one.</summary>
    public StopScope Scope(string id) => id == "" ? Work : Cleanup(id);

    private StopScope Cleanup(string id, StopSign.Place? from = null)
    {
        lock (key)
        {
            if (cleanups.TryGetValue(id, out StopScope? scope)) return scope;
            cleanups.Add(id, scope = new(this, id, from));
            if (before.RanOut.Contains(id)) scope.Trip(TookLonger);
            else if (Work.Why is not null) StartClock(scope);
            return scope;
        }
    }

    public void EndCleanup(string id)
    {
        lock (key)
        {
            if (cleanups.Remove(id) && Work.Why is not null) Write("cleanup ended", id);
        }
    }

    // A cleanup that runs already when the Stop comes has its whole time from then on. Without a Stop there is no limit.
    private void StartClock(StopScope cleanup)
    {
        if (cleanup.Why is not null) return;
        if (cleanup.From is { } from) Write("cleanup began", cleanup.Id, from.Row, from.Scope.Id);
        else Write("cleanup began", cleanup.Id);
        if (mistake == Mistake.StopAlsoEndsCleanup) cleanup.Trip(Work.Why!);
        Alarm.After(allowance, () =>
        {
            lock (key)
            {
                if (!cleanups.TryGetValue(cleanup.Id, out StopScope? now) || now != cleanup) return;
                Write("cleanup ran out", cleanup.Id);
                cleanup.Trip(TookLonger);
            }
        });
    }

    private string TookLonger => $"The cleanup took longer than {allowance.TotalSeconds:0.#} seconds.";

    // ---- What is owed or unknown ----

    internal string Owe(string what)
    {
        string id = Guid.NewGuid().ToString("N");
        lock (key)
        {
            owed.Add(id, what);
            Write("owed", id, what);
        }
        return id;
    }

    internal void Done(string id)
    {
        lock (key)
        {
            owed.Remove(id);
            Write("done", id);
        }
    }

    public void MarkUnknown(string step)
    {
        lock (key)
        {
            if (unknown.Add(step)) Write("unknown", step);
        }
    }

    public void MarkKnown(string step)
    {
        lock (key)
        {
            if (unknown.Remove(step)) Write("known", step);
        }
    }

    // It reaches the system at once, so it is there after the end of this process. It does not wait for the disk.
    private void Write(params string[] line) => journal.Write(JsonSerializer.SerializeToUtf8Bytes(line).Append((byte)'\n').ToArray());

    public void Dispose()
    {
        lock (key)
        {
            closed = true;
            cleanups.Clear();
            journal.Dispose();
        }
    }

    // ---- The file "stop" ----

    public static string? SavedStop(string folder)
    {
        string file = Path.Combine(folder, "stop");
        return File.Exists(file) ? File.ReadAllText(file) : null;
    }

    /// <summary>Also for the process that watches over the execution. The first one to save it wins.</summary>
    public static string SaveStop(string folder, string why)
    {
        string file = Path.Combine(folder, "stop"), half = $"{file}.{Guid.NewGuid():N}";
        using (var stream = new FileStream(half, FileMode.CreateNew))
        {
            stream.Write(System.Text.Encoding.UTF8.GetBytes(why));
            stream.Flush(flushToDisk: true);
        }
        try { File.Move(half, file); }
        catch (IOException) when (File.Exists(file)) { File.Delete(half); }
        return File.ReadAllText(file);
    }
}

/// <summary>What the journal of an execution says. The process that watches over it reads the same file.</summary>
public sealed class StopJournal
{
    /// <summary>How many late cleanups of one piece of work, one after the other, still hold back the end of the process.</summary>
    public const int MostInARow = 100;

    // The counted cleanups that run, and the piece of work that each is from.
    private readonly Dictionary<string, string> counted = [];
    private readonly Dictionary<string, Row> rows = [];

    private sealed class Row
    {
        /// <summary>Began after the end of the last one that was counted. So the count is that of the longest row, one after the other.</summary>
        public HashSet<string> Next { get; } = [];
        public int Count { get; set; }
    }

    public DateTimeOffset? Began { get; private set; }
    public Dictionary<string, string> Owed { get; } = [];
    public HashSet<string> Unknown { get; } = [];
    /// <summary>Cleanups that run after a Stop and are within their time.</summary>
    public HashSet<string> Running { get; } = [];
    public HashSet<string> RanOut { get; } = [];

    /// <summary>
    /// The piece of work of this cleanup began so many after the Stop, one after the other, that it goes on in spite of it.
    /// Not counted are what was due when the Stop came, such as a finally block whose try had begun, what is inside a cleanup
    /// that is within its time, and the cleanup lanes of the graph.
    /// </summary>
    public bool TooMany(string cleanup) => counted.TryGetValue(cleanup, out string? piece) && rows.TryGetValue(piece, out Row? row) && row.Count >= MostInARow;

    private void Begin(string cleanup, string? piece, string? around)
    {
        Running.Add(cleanup);
        if (piece is null) return;
        counted[cleanup] = piece;
        if (Running.Contains(around!)) return;
        if (!rows.TryGetValue(piece, out Row? row)) rows.Add(piece, row = new());
        row.Next.Add(cleanup);
    }

    private void End(string cleanup)
    {
        Running.Remove(cleanup);
        if (!counted.Remove(cleanup, out string? piece) || !rows.TryGetValue(piece, out Row? row) || !row.Next.Contains(cleanup)) return;
        row.Count++;
        row.Next.Clear();
    }

    public static StopJournal Read(string folder)
    {
        var journal = new StopJournal();
        string file = Path.Combine(folder, "journal");
        if (!File.Exists(file)) return journal;
        using var reader = new StreamReader(new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite));
        while (reader.ReadLine() is { } text)
        {
            string[] line;
            // Only the last line of a process can be cut off.
            try { line = JsonSerializer.Deserialize<string[]>(text)!; } catch (JsonException) { continue; }
            switch (line[0])
            {
                case "began": journal.Began = DateTimeOffset.Parse(line[1]); break;
                case "owed": journal.Owed.Add(line[1], line[2]); break;
                case "done": journal.Owed.Remove(line[1]); break;
                // The cleanups that ran in the process before do not run any more.
                case "next process": journal.Running.Clear(); journal.counted.Clear(); journal.rows.Clear(); break;
                case "unknown": journal.Unknown.Add(line[1]); break;
                case "known": journal.Unknown.Remove(line[1]); break;
                case "cleanup began": journal.Begin(line[1], line.ElementAtOrDefault(2), line.ElementAtOrDefault(3)); break;
                case "cleanup ended": journal.End(line[1]); break;
                case "cleanup ran out": journal.End(line[1]); journal.RanOut.Add(line[1]); break;
            }
        }
        return journal;
    }

    /// <summary>For the process that watches: the one that ran the cleanup is gone and could not say so itself.</summary>
    public static void RunOut(string folder, IEnumerable<string> cleanups) =>
        File.AppendAllText(Path.Combine(folder, "journal"), "\n" + string.Concat(cleanups.Select(id => JsonSerializer.Serialize(new[] { "cleanup ran out", id }) + "\n")));
}

/// <summary>Calls back after a time, on a thread of its own. The timers of .NET wait for the threads that an endless loop may hold.</summary>
internal static class Alarm
{
    private static readonly PriorityQueue<Action, long> Waiting = new();

    static Alarm() => new Thread(Run) { IsBackground = true, Name = "alarm" }.Start();

    public static void After(TimeSpan time, Action action)
    {
        lock (Waiting)
        {
            Waiting.Enqueue(action, Environment.TickCount64 + (long)Math.Max(0, time.TotalMilliseconds));
            Monitor.Pulse(Waiting);
        }
    }

    private static void Run()
    {
        while (true)
        {
            Action action;
            lock (Waiting)
            {
                if (!Waiting.TryPeek(out _, out long at)) { Monitor.Wait(Waiting); continue; }
                if (at - Environment.TickCount64 is > 0 and var left) { Monitor.Wait(Waiting, (int)Math.Min(left, int.MaxValue)); continue; }
                action = Waiting.Dequeue();
            }
            action();
        }
    }
}
