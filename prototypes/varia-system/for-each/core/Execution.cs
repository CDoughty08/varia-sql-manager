using System.Text;
using System.Text.Json;
using Varia.Proof.Contract;

namespace Varia.Proof.Core;

/// <summary>What an execution has done so far. <paramref name="Outcome"/> is null while it is not finished.</summary>
public sealed record Report(Outcome? Outcome, string? Error, IReadOnlyList<ReportLine> Lanes, IReadOnlyList<ReportLine> Work, IReadOnlyList<HistoryLine> History);
public sealed record ReportLine(string Path, Outcome? Outcome, string? Error, JsonElement? Result, int Tries);
public sealed record HistoryLine(string What, string Path);

/// <summary>
/// The core for one execution of a graph. It runs the steps and saves everything. Containers only answer its questions.
/// If the process dies, open the same file again with the same graph: a step whose end was not saved runs again, and an
/// event whose answer was not saved is asked again.
/// </summary>
public sealed class Execution : IDisposable
{
    private readonly Store store;
    private readonly Toolbox tools;
    private readonly Graph graph;
    private readonly Action<string> point;
    private readonly Dictionary<string, Node> nodes = [];
    private readonly Dictionary<long, IGraphContainer> containers = [];

    /// <param name="point">Is called at every point where a test may want to end the process.</param>
    public Execution(string file, Graph graph, Toolbox tools, Action<string>? point = null)
    {
        (this.graph, this.tools, this.point) = (graph, tools, point ?? (_ => { }));
        string shape = graph.Check(tools);
        Collect(graph.Lane);
        store = new Store(file, this.point);
        try
        {
            if (store.IsNew) store.Save("create", () =>
            {
                store.CreateTables();
                store.Write("INSERT INTO execution (graph) VALUES (?1)", shape);
                StartLane(null, "", "", "", "{}", graph.Lane);
            });
            else
            {
                if (store.Read("SELECT graph FROM execution", row => row.Text(0)).Single() != shape) throw new InvalidOperationException("The file belongs to an execution of another graph.");
                store.Save("resume", () => store.Write("UPDATE work SET status = 'ready' WHERE status = 'running'"));
            }
        }
        catch { store.Dispose(); throw; }

        void Collect(Lane lane)
        {
            foreach (Node node in lane.Nodes)
            {
                nodes.Add(node.Id, node);
                foreach (Lane inner in node.Lanes.Values) Collect(inner);
            }
        }
    }

    /// <param name="stop">Is handed to the steps. What else a Stop does is not part of this proof.</param>
    public async Task<Report> RunAsync(CancellationToken stop = default)
    {
        List<Task<StepEnd>> running = [];
        while (true)
        {
            if (store.Read("SELECT id, work, lane FROM event ORDER BY id LIMIT 1", row => (row.Number(0), row.Number(1), row.NumberOrNull(2))) is [var (id, container, lane)])
            {
                Ask(id, container, lane);
                continue;
            }
            foreach (Work work in store.Read($"SELECT {Work.Columns} FROM work WHERE status = 'ready' ORDER BY id", Work.From)) running.Add(Begin(work, stop));
            if (running.Count == 0) return Report();
            Task<StepEnd> ended = await Task.WhenAny(running);
            running.Remove(ended);
            StepEnd end = await ended;
            store.Save($"end {end.Work.Path}", () => EndWork(end.Work, end.Outcome, end.Error, end.Result));
        }
    }

    public Report Report()
    {
        List<ReportLine> lanes = store.Read("SELECT path, outcome, error, result FROM lane ORDER BY path", row => new ReportLine(row.Text(0), OutcomeOf(row, 1), row.TextOrNull(2), row.Json(3), 0));
        List<ReportLine> work = store.Read("SELECT path, outcome, error, result, tries FROM work ORDER BY path", row => new ReportLine(row.Text(0), OutcomeOf(row, 1), row.TextOrNull(2), row.Json(3), (int)row.Number(4)));
        ReportLine whole = lanes.Single(lane => lane.Path == "");
        return new(whole.Outcome, whole.Error, lanes, work, store.Read("SELECT what, path FROM history ORDER BY id", row => new HistoryLine(row.Text(0), row.Text(1))));

        static Outcome? OutcomeOf(Store.Row row, int column) => row.TextOrNull(column) is null ? null : row.Enum<Outcome>(column);
    }

    public void Dispose() => store.Dispose();

    // ---- Steps ----

    private Task<StepEnd> Begin(Work work, CancellationToken stop)
    {
        store.Save($"begin {work.Path}", () =>
        {
            store.Write("UPDATE work SET status = 'running', tries = tries + 1 WHERE id = ?1", work.Id);
            History("step began", work.Path);
        });
        Node node = nodes[work.Node];
        // Read here, because the step runs on another thread.
        var context = new StepContext(work.Path, work.Tries + 1, node, ScopeOf(work.Lane), point);
        return Task.Run(async () =>
        {
            try
            {
                object? result = await tools.Make<IGraphStep>(node.Tool).RunAsync(context, stop);
                return new StepEnd(work, Outcome.Succeeded, null, JsonSerializer.Serialize(result));
            }
            catch (Exception error) { return new StepEnd(work, Outcome.Failed, error.Message, null); }
        });
    }

    // ---- Containers ----

    /// <summary>Gives one event to a container, and saves its answer together with the new work that follows from it.</summary>
    private void Ask(long id, long workId, long? laneId)
    {
        Work work = store.Read($"SELECT {Work.Columns} FROM work WHERE id = ?1", Work.From, workId).Single();
        ContainerEvent happened = laneId is null ? new Started() : store.Read($"SELECT {EndedColumns} FROM lane WHERE id = ?1", EndedLane, laneId).Single();
        Answer? answer = null;
        string? refusal = null;
        // Everything that comes from the extension runs before the save, also its lists and what turns its state into JSON.
        try
        {
            // The object is kept, as an ordinary program would do. So a container that remembers something in a field gets
            // away with it until the process ends.
            if (!containers.TryGetValue(workId, out IGraphContainer? container)) containers.Add(workId, container = tools.Make<IGraphContainer>(nodes[work.Node].Tool));
            answer = Check(work, container.Decide(new Moment(this, work, happened)));
        }
        catch (Exception error) { refusal = error.Message; }

        store.Save($"answer {work.Path} {(happened is LaneEnded ended ? $"{ended.Lane}[{JsonSerializer.Serialize(ended.Key)}] ended" : "started")}", () =>
        {
            if (answer is null)
            {
                // It is not asked again. The lanes that run already go on to their end, and then the container has failed.
                store.Write("UPDATE work SET status = 'refused', error = ?2 WHERE id = ?1", work.Id, refusal);
                store.Write("DELETE FROM event WHERE work = ?1", work.Id);
                EndRefused(work, refusal);
                return;
            }
            store.Write("DELETE FROM event WHERE id = ?1", id);
            store.Write("UPDATE work SET state = ?2 WHERE id = ?1", work.Id, answer.State);
            foreach ((string name, string[] values) in answer.Lists)
                for (int place = 0; place < values.Length; place++) store.Write("INSERT INTO list (work, name, place, value) VALUES (?1, ?2, ?3, ?4)", work.Id, name, place, values[place]);
            foreach ((string name, string key, string variables) in answer.Lanes) StartLane(work, name, key, $"{work.Path}.{name}[{JsonSerializer.Serialize(key)}]", variables, nodes[work.Node].Lanes[name]);
            if (answer.Finish is { } finish) EndWork(work, finish.Outcome, finish.Error, answer.Result);
        });
    }

    /// <summary>Checks the rules that every container must keep, and turns the answer into what is saved.</summary>
    private Answer Check(Work work, Decision decision)
    {
        Node node = nodes[work.Node];
        Scope around = ScopeOf(work.Lane);
        StartLane[] starts = [.. decision.Commands.OfType<StartLane>()];
        Finish[] finishes = [.. decision.Commands.OfType<Finish>()];
        SaveList[] lists = [.. decision.Commands.OfType<SaveList>()];
        if (decision.Commands.Any(command => command is not (Contract.StartLane or Finish or SaveList))) throw new InvalidOperationException($"{node.Id} gave a command that the core does not know.");
        // Two of them could be the same once they are saved, and that would stop the whole execution and not only the container.
        if (starts.SelectMany(start => start.Variables.Keys.Append(start.Key)).Concat(lists.Select(list => list.Name)).Any(text => !IsSavedAsItIs(text))) throw new InvalidOperationException($"{node.Id} gave a name or key that cannot be saved as it is.");
        HashSet<(string, string)> started = [];
        foreach (StartLane start in starts)
        {
            if (!node.Lanes.ContainsKey(start.Lane)) throw new InvalidOperationException($"{node.Id} started the lane {start.Lane}, which it does not have.");
            if (!started.Add((start.Lane, start.Key)) || store.One("SELECT count(*) FROM lane WHERE work = ?1 AND name = ?2 AND key = ?3", work.Id, start.Lane, start.Key) > 0)
                throw new InvalidOperationException($"{node.Id} started the lane {start.Lane} twice with the key \"{start.Key}\".");
            if (start.Variables.Keys.FirstOrDefault(around.Values.ContainsKey) is { } hidden) throw new InvalidOperationException($"The variable {hidden} of {node.Id} would hide one around it.");
            // Steps give their result under their id, so the two would meet later.
            if (start.Variables.Keys.FirstOrDefault(nodes.ContainsKey) is { } taken) throw new InvalidOperationException($"The variable {taken} of {node.Id} has the name of a node.");
        }
        if (lists.GroupBy(list => list.Name).Any(group => group.Count() > 1) || lists.Any(list => store.One("SELECT count(*) FROM list WHERE work = ?1 AND name = ?2", work.Id, list.Name) > 0)) throw new InvalidOperationException($"{node.Id} saved a list twice.");
        if (finishes is [{ Outcome: not (Outcome.Succeeded or Outcome.Failed) } wrong]) throw new InvalidOperationException($"{node.Id} finished as {wrong.Outcome}, but it can only succeed or fail.");
        // A lane can have ended although the container was not told yet. The event that is being answered is still there, so
        // more than one means that another one waits.
        bool more = starts.Length > 0 || OpenLanes(work.Id) > 0 || store.One("SELECT count(*) FROM event WHERE work = ?1", work.Id) > 1;
        if (finishes.Length > 1) throw new InvalidOperationException($"{node.Id} finished twice in one answer.");
        if (finishes.Length == 1 && more) throw new InvalidOperationException($"{node.Id} finished before it was told that everything inside it has ended.");
        if (finishes.Length == 0 && !more) throw new InvalidOperationException($"{node.Id} waits, but nothing inside it runs.");
        return new(JsonSerializer.Serialize(decision.State), [.. lists.Select(list => (list.Name, list.Values.Select(value => JsonSerializer.Serialize(value)).ToArray()))],
            [.. starts.Select(start => (start.Lane, start.Key, JsonSerializer.Serialize(start.Variables)))], finishes.SingleOrDefault(), finishes is [{ } finish] ? JsonSerializer.Serialize(finish.Result) : null);
    }

    // Half of a pair of UTF-16 is saved as another character.
    private static bool IsSavedAsItIs(string? text) => text is not null && Encoding.UTF8.GetString(Encoding.UTF8.GetBytes(text)) == text;

    // ---- What follows from an end. All of it belongs to the save around it. ----

    private void EndWork(Work work, Outcome outcome, string? error, string? result)
    {
        store.Write("UPDATE work SET status = 'ended', outcome = ?2, error = ?3, result = ?4 WHERE id = ?1", work.Id, outcome.ToString(), error, result);
        History("work ended", work.Path);
        containers.Remove(work.Id);
        Advance(work.Lane);
    }

    private void StartLane(Work? work, string name, string key, string path, string variables, Lane lane)
    {
        long id = store.Insert("INSERT INTO lane (work, name, key, path, variables, status) VALUES (?1, ?2, ?3, ?4, ?5, 'open')", work?.Id, name, key, path, variables);
        History("lane started", path);
        Advance(id);
    }

    /// <summary>Starts what can start in a lane now, or ends the lane if nothing is left. After a failure nothing new starts.</summary>
    private void Advance(long laneId)
    {
        (long? workId, string name, string path) = store.Read("SELECT work, name, path FROM lane WHERE id = ?1", row => (row.NumberOrNull(0), row.Text(1), row.Text(2)), laneId).Single();
        Work? work = workId is null ? null : store.Read($"SELECT {Work.Columns} FROM work WHERE id = ?1", Work.From, workId).Single();
        Lane lane = work is null ? graph.Lane : nodes[work.Node].Lanes[name];
        Dictionary<string, (string Status, string? Outcome, string? Error)> begun = store.Read("SELECT node, status, outcome, error FROM work WHERE lane = ?1", row => (row.Text(0), (row.Text(1), row.TextOrNull(2), row.TextOrNull(3))), laneId).ToDictionary();
        // By the place in the graph and not by time, so that two failures at the same moment always give the same error.
        Node? failed = lane.Nodes.FirstOrDefault(node => begun.TryGetValue(node.Id, out var one) && one.Outcome == nameof(Outcome.Failed));
        Node[] next = failed is not null ? [] : [.. lane.Nodes.Where(node => !begun.ContainsKey(node.Id) && node.After.All(id => begun.TryGetValue(id, out var one) && one.Status == "ended"))];
        foreach (Node node in next)
        {
            string nodePath = path == "" ? node.Id : $"{path}/{node.Id}";
            bool container = tools.Has<IGraphContainer>(node.Tool);
            long id = store.Insert("INSERT INTO work (lane, node, path, status) VALUES (?1, ?2, ?3, ?4)", laneId, node.Id, nodePath, container ? "open" : "ready");
            if (container) store.Write("INSERT INTO event (work) VALUES (?1)", id);
        }
        if (next.Length > 0 || begun.Values.Any(one => one.Status != "ended")) return;

        (Outcome outcome, string? error, string? result) = (failed is null ? Outcome.Succeeded : Outcome.Failed, failed is null ? null : begun[failed.Id].Error, null as string);
        if (failed is null && lane.Result is not null)
        {
            try { result = JsonSerializer.Serialize(lane.Result(ScopeOf(laneId))); }
            catch (Exception wrong) { (outcome, error) = (Outcome.Failed, wrong.Message); }
        }
        store.Write("UPDATE lane SET status = 'ended', outcome = ?2, error = ?3, result = ?4 WHERE id = ?1", laneId, outcome.ToString(), error, result);
        History("lane ended", path);
        if (work is null) return;
        if (work.Status == "refused") EndRefused(work, work.Error);
        else store.Write("INSERT INTO event (work, lane) VALUES (?1, ?2)", work.Id, laneId);
    }

    private void EndRefused(Work work, string? refusal)
    {
        if (OpenLanes(work.Id) == 0) EndWork(work, Outcome.Failed, refusal, null);
    }

    // ---- Reading ----

    private const string EndedColumns = "name, key, outcome, error, result";
    private static LaneEnded EndedLane(Store.Row row) => new(row.Text(0), row.Text(1), row.Enum<Outcome>(2), row.TextOrNull(3), row.Json(4));

    private long OpenLanes(long work) => store.One("SELECT count(*) FROM lane WHERE work = ?1 AND status = 'open'", work);

    private void History(string what, string path) => store.Write("INSERT INTO history (what, path) VALUES (?1, ?2)", what, path);

    /// <summary>The variables of this lane and of all lanes around it, and what their finished nodes gave.</summary>
    private Scope ScopeOf(long laneId)
    {
        Dictionary<string, JsonElement> values = [];
        for (long? id = laneId; id is not null;)
        {
            (long? work, JsonElement variables) = store.Read("SELECT work, variables FROM lane WHERE id = ?1", row => (row.NumberOrNull(0), row.Json(1)!.Value), id).Single();
            foreach (JsonProperty variable in variables.EnumerateObject()) values.Add(variable.Name, variable.Value);
            foreach ((string node, JsonElement? result) in store.Read("SELECT node, result FROM work WHERE lane = ?1 AND outcome = 'Succeeded'", row => (row.Text(0), row.Json(1)), id)) values.Add(node, result!.Value);
            id = work is null ? null : store.One("SELECT lane FROM work WHERE id = ?1", work);
        }
        return new(values);
    }

    private sealed record Work(long Id, long Lane, string Node, string Path, string Status, int Tries, string? State, string? Error)
    {
        public const string Columns = "id, lane, node, path, status, tries, state, error";
        public static Work From(Store.Row row) => new(row.Number(0), row.Number(1), row.Text(2), row.Text(3), row.Text(4), (int)row.Number(5), row.TextOrNull(6), row.TextOrNull(7));
    }

    private sealed record StepEnd(Work Work, Outcome Outcome, string? Error, string? Result);
    private sealed record Answer(string State, (string Name, string[] Values)[] Lists, (string Lane, string Key, string Variables)[] Lanes, Finish? Finish, string? Result);

    private static object? Setting(Node node, string name, Scope scope) => node.Settings.TryGetValue(name, out var work) ? work(scope) : throw new InvalidOperationException($"{node.Id} has no setting {name}.");

    // Through JSON, so that a value is the same whether it was saved in between or not.
    private static T As<T>(object? value) => JsonSerializer.SerializeToElement(value).Deserialize<T>()!;

    private sealed class StepContext(string path, int count, Node node, Scope scope, Action<string> point) : IStepContext
    {
        public string Path => path;
        public int Try => count;
        public T Setting<T>(string name) => As<T>(Execution.Setting(node, name, scope));
        public T Setting<T>(string name, T otherwise) => node.Settings.ContainsKey(name) ? Setting<T>(name) : otherwise;
        public void Point(string name) => point($"step {path}: {name}");
    }

    private sealed class Moment(Execution core, Work work, ContainerEvent happened) : IMoment
    {
        private readonly Lazy<Scope> scope = new(() => core.ScopeOf(work.Lane));

        public ContainerEvent Event => happened;
        public T State<T>() => work.State is { } state ? JsonSerializer.Deserialize<T>(state)! : throw new InvalidOperationException($"{work.Path} has no state yet.");
        public bool Has(string setting) => core.nodes[work.Node].Settings.ContainsKey(setting);
        public T Setting<T>(string name, params (string Name, object? Value)[] variables) => As<T>(Execution.Setting(core.nodes[work.Node], name, scope.Value.With(variables)));
        public T Saved<T>(string list, int place) => JsonSerializer.Deserialize<T>(core.store.Read("SELECT value FROM list WHERE work = ?1 AND name = ?2 AND place = ?3", row => row.Text(0), work.Id, list, place).Single())!;
        public int SavedCount(string list) => (int)core.store.One("SELECT count(*) FROM list WHERE work = ?1 AND name = ?2", work.Id, list);
        public IEnumerable<LaneEnded> Ended => core.store.Read($"SELECT {EndedColumns} FROM lane WHERE work = ?1 AND status = 'ended' ORDER BY id", EndedLane, work.Id);
    }
}
