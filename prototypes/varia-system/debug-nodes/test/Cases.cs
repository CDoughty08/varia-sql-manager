using System.Diagnostics;
using static Varia.Proof.DebugNodes.Test.Program;

namespace Varia.Proof.DebugNodes.Test;

public static class Cases
{
    private static readonly string[] Five = ["update-servers", "--at-once", "5"];
    private const string Unknown = "nobody was watching";

    public static async Task AllAsync()
    {
        (string Name, Func<Task<string?>> Run)[] all =
        [
            // The terminal client against lists of nodes and values that were written by hand.
            ("price-line pauses at every node, in order and with the right values", () => TranscriptAsync("price-line", "price-line")),
            ("a condition in C# pauses in the right turn, and a changed value shows in the result", () => TranscriptAsync("change-a-value", "price-line")),
            ("update-servers steps into and out of a call, over waits, and through Finally", () => TranscriptAsync("update-one", "update-one")),
            ("a Function that calls itself: over, into and out of a call", () => TranscriptAsync("count-parts", "count-parts")),
            ("every node of every Function has its stop point, and pausing at all of them changes no result", EveryNodeAsync),
            ("a condition that does not compile or that fails says so", ConditionsAsync),

            // The same code with and without stop points.
            ("the same results with and without stop points: 500 rows, recursion, a loop", SameResultsAsync),
            ("the same order of all actions with and without stop points, one server at a time", () => SameOrderAsync(1)),
            ("the same order of the actions of each server with and without stop points, five at once", () => SameOrderAsync(5)),
            ("a stop point that is not used never gives up the thread", NoExtraWaitAsync),
            ("a stop point that somebody watches, but that does not pause, never gives up the thread", NoExtraWaitWatchedAsync),

            // Five at once.
            ("five at once, one paused: the others run to their end", OthersRunAsync),
            ("five at once, a pause that all reach: five pause, one steps, four stay", AllReachAsync),
            ("five at once, a step past the end of an item pauses after the loop, not in another item", PastTheEndAsync),
            ("five at once, holding the others: they stop at their next node and go on together", HoldAsync),
            ("holding the others: a step past the end of an item finds the loop waiting for the held ones", HoldPastTheEndAsync),
            ("a pause longer than a time limit of the Function does not use it up", () => ClockAsync(standsStill: true)),
            ("if the clock went on during a pause, the time limit would end the item", () => ClockAsync(standsStill: false)),

            ("pause now stops a loop that runs without any pause, and Stop ends it", NowAsync),
            ("a pause that is set during a call shows the caller's node, and says that its values were not kept", CallerAsync),

            // Stop, and a client that is no longer there.
            ("Stop while five are paused inside a call: all cleanup runs and nothing else", StopAsync),
            ("Stop while paused in the cleanup itself: the cleanup runs to its end", StopInCleanupAsync),
            ("Stop ends a paused Function without waits", StopWithoutWaitsAsync),
            ("the client is killed during a pause: the Function stops and cleans up", () => GoneAsync("killed")),
            ("the client is killed during a pause, set to go on: the Function ends with its result", () => GoneAsync("killed", goOn: true)),
            ("Ctrl+C in the client's terminal during a pause: the Function stops and cleans up", () => GoneAsync("ctrl-c")),
            ("the client's input ends during a pause: the Function stops and cleans up, and the client shows it", () => GoneAsync("input ends")),
            ("the client is killed before the start: nothing runs", KillBeforeStartAsync),
            ("the client hangs during a pause: the Function stops and cleans up", SilentAsync),
            ("a line that is no message ends the talk: the Function stops and cleans up", NonsenseAsync),
            ("a client that never reads does not hold up a Function without a pause", DeafAsync),
            ("a client that never reads, but says that it is there: only the longest time ends a pause", DeafPauseAsync),
            ("a pause has a longest time, then the Function stops and cleans up", LongestPauseAsync),
            ("the client leaves during a pause: the Function ends with its result", LeaveAsync)
        ];
        // A few at a time. Each has processes of its own.
        await Parallel.ForEachAsync(all, new ParallelOptions { MaxDegreeOfParallelism = Math.Clamp(Environment.ProcessorCount, 2, 4) }, async (one, _) => await CaseAsync(one.Name, one.Run));
    }

    // --- Lists of nodes and values ---

    private static async Task<string?> TranscriptAsync(string script, string function) => Different(Expected(script), await TerminalAsync(script, function));

    private static async Task<string?> EveryNodeAsync()
    {
        // How often stop points are passed. The measurement divides by the same counts.
        (string Function, int Pauses)[] examples = [("price-line", 10 + 5), ("count-parts", 3 * 3 + 7 * 2), ("add-up", 3 + 1000), ("update-servers", 2 + 8 * (4 + 1 + 7) + 4 * 8)];
        foreach ((string function, int pauses) in examples)
        {
            Outcome alone = await AloneAsync(stops: false, function);
            string file = NewFile();
            await using var session = new Session([function, "--result", file]);
            await session.ReadyAsync();
            var seen = new List<string>();
            string? odd = null;
            session.Heard += message =>
            {
                if (message.Kind != "paused") return;
                PlaceInfo here = message.Calls![0];
                seen.Add($"{here.Function}/{here.Node}");
                string[] known = [.. session.Functions.Single(one => one.Name == here.Function).Nodes.Single(one => one.Name == here.Node).Variables.Select(one => one.Name)];
                if (!known.SequenceEqual(here.Values?.Select(one => one.Name) ?? [])) odd ??= $"{here.Function}/{here.Node} did not show {string.Join(", ", known)}";
            };
            string[] called = function == "update-servers" ? [function, "install-package"] : [function];
            string[] nodes = [.. session.Functions.Where(one => called.Contains(one.Name)).SelectMany(one => one.Nodes.Select(node => $"{one.Name}/{node.Name}"))];
            foreach (string node in nodes) if (await session.PauseAtAsync(node.Split('/')[0], node.Split('/')[1]) is { } error) return error;
            session.Send(new() { Do = "start" });
            while (await session.PausedAsync() is { } paused) session.Go("go", paused.Flow);
            Outcome stepped = await OutcomeAsync(file);
            if (odd is not null) return odd;
            if (nodes.Except(seen).ToArray() is { Length: > 0 } missing) return $"No pause at {string.Join(", ", missing)}.";
            if (seen.Count != pauses) return $"{function} paused {seen.Count} times instead of {pauses}.";
            if (Compare(alone, stepped, eachServer: true) is { } wrong) return $"{function}: {wrong}";
        }
        return null;
    }

    private static async Task<string?> ConditionsAsync()
    {
        await using var session = new Session(["price-line", "--result", NewFile()]);
        await session.ReadyAsync();
        string? error = await session.PauseAtAsync("price-line", "if-valid", "discount.Rte > 0");
        if (error?.Contains("'Rte'") != true) return $"The compiler said: {error}";
        if (await session.PauseAtAsync("price-line", "if-valid", "10 / (discountTurn - 2) > 100") is { } wrong) return wrong;
        session.Send(new() { Do = "start" });
        FromRun? paused = await session.PausedAsync();
        return paused?.Why == "condition-failed: Attempted to divide by zero." && Value(paused, "discountTurn") == "2" ? null : $"{paused?.Why}, turn {Value(paused, "discountTurn")}";
    }

    // --- With and without stop points ---

    private static string? Compare(Outcome left, Outcome right, bool eachServer)
    {
        static string ByServer(string[] log) => string.Join('\n', log.GroupBy(line => line[..6]).OrderBy(group => group.Key).SelectMany(group => group));
        if (left.State != "done" || right.State != "done") return $"{left.State}, {right.State}";
        if (left.Result != right.Result) return $"{left.Result} is not {right.Result}";
        return eachServer ? Different(ByServer(left.Log), ByServer(right.Log)) : Different(string.Join('\n', left.Log), string.Join('\n', right.Log));
    }

    private static async Task<string?> SameResultsAsync()
    {
        foreach (string function in new[] { "price-lines", "count-parts", "add-up" })
            if (Compare(await AloneAsync(false, function), await AloneAsync(true, function), eachServer: false) is { } wrong) return $"{function}: {wrong}";
        return null;
    }

    private static async Task<string?> SameOrderAsync(int atOnce)
    {
        string[] arguments = ["update-servers", "--at-once", $"{atOnce}"];
        Outcome without = await AloneAsync(false, arguments), with = await AloneAsync(true, arguments);
        if (without.MostAtOnce != atOnce || with.MostAtOnce != atOnce) return $"{without.MostAtOnce} and {with.MostAtOnce} at once";
        return without.Log.Length == 8 * 4 + 4 * 3 ? Compare(without, with, eachServer: atOnce > 1) : $"{without.Log.Length} actions";
    }

    private static async Task<string?> NoExtraWaitAsync()
    {
        foreach (bool stops in new[] { false, true })
            if (await AloneAsync(stops, "install-at-once", "--wait", "0") is var outcome && outcome.Result != "over when the call came back: True, on the same thread: True") return $"{(stops ? "with" : "without")}: {outcome.State}, {outcome.Result}";
        return null;
    }

    private static async Task<string?> NoExtraWaitWatchedAsync()
    {
        // A pause in another Function, and one in this Function whose condition is never true.
        foreach ((string function, string node, string? condition) in new[] { ("price-line", "send", null), ("install-package", "copy", "version == \"none\"") })
        {
            string file = NewFile();
            await using var session = new Session(["install-at-once", "--wait", "0", "--result", file]);
            await session.ReadyAsync();
            if (await session.PauseAtAsync(function, node, condition) is { } wrong) return wrong;
            session.Send(new() { Do = "start" });
            if (await OutcomeAsync(file) is var outcome && outcome.Result != "over when the call came back: True, on the same thread: True") return $"{function}/{node}: {outcome.State}, {outcome.Result}";
        }
        return null;
    }

    // --- Five at once ---

    private static string? Value(FromRun? paused, string name) => paused?.Calls![0].Values?.FirstOrDefault(one => one.Name == name)?.Text;
    private static string Item(FromRun paused) => paused.Calls!.First(call => call.Item is not null).Item!;
    private static string Place(FromRun paused) => $"{Item(paused)} {paused.Calls![0].Node} {paused.Why}";
    private static string Where(Session session) => string.Join(", ", session.Paused.Select(Place).Order());

    /// <summary>Starts eight servers, five at once, with one pause.</summary>
    private static async Task<Session> StartAsync(string file, string function, string node, string? condition, params string[] options)
    {
        var session = new Session([.. Five, "--result", file, .. options]);
        await session.ReadyAsync();
        if (await session.PauseAtAsync(function, node, condition) is { } wrong) throw new InvalidOperationException(wrong);
        session.Send(new() { Do = "start" });
        return session;
    }

    private static async Task<string?> AsWithoutAsync(string file) => Compare(await AloneAsync(false, Five), await OutcomeAsync(file), eachServer: true);

    private static async Task<string?> OthersRunAsync()
    {
        string file = NewFile();
        await using Session session = await StartAsync(file, "update-servers", "install", "server.Id == \"web-03\"");
        await session.UntilAsync(one => one.Log.Count(line => line.EndsWith("back")) == 7 && one.Paused.Length == 1, "seven servers done and one paused");
        if (Where(session) != "web-03 install pause") return Where(session);
        if (!session.Log.Where(line => line.StartsWith("web-03")).SequenceEqual(["web-03 out"])) return "web-03 did something while it was paused";
        session.Go();
        return await AsWithoutAsync(file);
    }

    private static async Task<string?> AllReachAsync()
    {
        string file = NewFile();
        await using Session session = await StartAsync(file, "update-servers", "remove", null);
        await session.UntilAsync(one => one.Paused.Length == 5, "five paused");
        string[] first = [.. session.Paused.Select(Item)];
        FromRun chosen = session.Paused[2];
        session.Go("next", chosen.Flow);
        await session.UntilAsync(one => one.Paused.Length == 5, "the one that took a step paused again");
        string[] places = [.. session.Paused.Select(Place)];
        if (places.Count(place => place.EndsWith(" remove pause")) != 4 || !places.Contains($"{Item(chosen)} each-package next")) return string.Join(", ", places);
        // No place for a sixth, and nobody but the chosen one has done anything.
        if (!session.Log.SequenceEqual([$"{Item(chosen)} out"])) return string.Join(", ", session.Log);
        if (session.Paused.Select(Item).Except(first).Any()) return "a sixth server began";
        while (await session.PausedAsync() is not null) session.Go();
        return await AsWithoutAsync(file);
    }

    private static async Task<string?> PastTheEndAsync()
    {
        string file = NewFile();
        await using Session session = await StartAsync(file, "update-servers", "put-back", "server.Id == \"web-01\"");
        FromRun paused = (await session.PausedAsync())!;
        session.Go("next", paused.Flow);
        FromRun? after = await session.PausedAsync();
        if (after is null || after.Why != "next" || after.Calls![0].Node != "return" || after.Calls[0].Item is not null) return $"then came {after?.Calls![0].Item} {after?.Calls![0].Node} {after?.Why}";
        if (session.Log.Count(line => line.EndsWith("back")) != 8) return "it paused before all servers were done";
        session.Go();
        return await AsWithoutAsync(file);
    }

    private static async Task<string?> HoldAsync()
    {
        string file = NewFile();
        await using Session session = await StartAsync(file, "update-servers", "install", "server.Id == \"web-03\"", "--others", "hold");
        await session.UntilAsync(one => one.Paused.Length == 5, "one paused and four held");
        if (session.Paused.Count(one => one.Why == "held") != 4 || !Where(session).Contains("web-03 install pause")) return Where(session);
        string held = string.Join(", ", session.Paused.Where(one => one.Why == "held").Select(Place));
        FromRun chosen = session.Paused.Single(one => one.Why == "pause");
        int before = session.Log.Length;
        // Over the call, which holds nobody of its own nodes back, to the node after it.
        session.Go("next", chosen.Flow);
        await session.UntilAsync(one => one.Paused.Length == 5, "the next node of web-03");
        if (!Where(session).Contains("web-03 add-updated next") || held != string.Join(", ", session.Paused.Where(one => one.Why == "held").Select(Place))) return $"{held} became {Where(session)}";
        if (!session.Log[before..].SequenceEqual(["web-03 copied shop 2.1", "web-03 installed shop 2.1"])) return string.Join(", ", session.Log[before..]);
        await session.AskAsync(new() { Do = "remove", Function = "update-servers", Node = "install" });
        session.Go();
        return await AsWithoutAsync(file);
    }

    private static async Task<string?> HoldPastTheEndAsync()
    {
        string file = NewFile();
        await using Session session = await StartAsync(file, "update-servers", "put-back", "server.Id == \"web-01\"", "--others", "hold");
        await session.UntilAsync(one => one.Paused.Length == 5, "one paused and four held");
        FromRun chosen = session.Paused.Single(one => one.Why == "pause");
        bool ended = false;
        session.Heard += message => ended |= message.Kind == "item-ended" && message.Flow == chosen.Flow;
        session.Go("next", chosen.Flow);
        // The next server takes the free place and is held at its first node.
        await session.UntilAsync(one => ended && one.Paused.Length == 5, "web-01 ended and another one held");
        if (session.Paused.Any(one => one.Why != "held")) return Where(session);
        session.Go();
        // Now the step can end, after the loop.
        if (await session.PausedAsync() is not { Why: "next" } after || after.Calls![0].Node != "return") return "the step did not end after the loop";
        session.Go();
        return await AsWithoutAsync(file);
    }

    private static async Task<string?> ClockAsync(bool standsStill)
    {
        string file = NewFile();
        await using Session session = await StartAsync(file, "install-package", "install", "server.Id == \"web-03\"", "--limit", "3000", "--clocks", standsStill ? "stand-still" : "go-on");
        await session.UntilAsync(one => one.Paused.Length == 1, "a pause");
        await Task.Delay(standsStill ? 3500 : 0);
        if (standsStill)
        {
            if (session.Paused.Length != 1) return "it was not paused any more";
            session.Go();
            return await AsWithoutAsync(file);
        }
        Outcome outcome = await OutcomeAsync(file);
        return outcome.State == "failed: a time limit ended it" && outcome.OutOfRotation.Length == 0 ? null : $"{outcome.State}, {outcome.Result}";
    }

    private static async Task<string?> NowAsync()
    {
        string file = NewFile();
        await using var session = new Session(["add-up-for-ever", "--result", file]);
        await session.ReadyAsync();
        session.Send(new() { Do = "start" });
        for (int i = 0; i < 100; i++)
        {
            // Lets the loop run for a while with nobody watching.
            await Task.Delay(50);
            session.Send(new() { Do = "now" });
            FromRun? paused = await session.PausedAsync();
            // Right after the start it can still be before the loop.
            if (paused?.Why == "now" && paused.Calls![0].Node == "set-total" && int.Parse(Value(paused, "turn")!) > 1000)
            {
                session.Send(new() { Do = "stop" });
                Outcome outcome = await OutcomeAsync(file);
                return outcome.State == "stopped" ? null : outcome.State;
            }
            session.Go();
        }
        return "never paused inside the loop";
    }

    private static async Task<string?> CallerAsync()
    {
        await using var session = new Session(["update-one", "--result", NewFile(), "--wait", "500"]);
        await session.ReadyAsync();
        session.Send(new() { Do = "start" });
        // Now it waits in install-package, one and a half seconds before the next node.
        await session.UntilAsync(one => one.Log.Contains("web-02 installed mail-tools 1.4"), "the tools");
        if (await session.PauseAtAsync("install-package", "install") is { } wrong) return wrong;
        FromRun paused = (await session.PausedAsync())!;
        string calls = string.Join(", ", paused.Calls!.Select(call => $"{call.Function}/{call.Node} {(call.Values is null ? Unknown : $"{call.Values.Length} values")}"));
        return calls == $"install-package/install 3 values, update-servers/install {Unknown}" ? null : calls;
    }

    // --- Stop, and a client that is no longer there ---

    /// <summary>The five servers that were taken out were put back, and nothing else was done after <paramref name="done"/>.</summary>
    private static string? CleanedUp(Outcome outcome, string state, string? alone, string[] done)
    {
        if (outcome.State != state || outcome.Alone != alone) return $"{outcome.State}, {outcome.Alone}";
        if (outcome.OutOfRotation.Length != 0) return $"still out: {string.Join(", ", outcome.OutOfRotation)}";
        string[] after = [.. outcome.Log.Skip(done.Length).Order()], expected = [.. done.Where(line => line.EndsWith(" out")).Select(line => line.Replace(" out", " back")).Order()];
        return after.SequenceEqual(expected) ? null : $"afterwards: {string.Join(", ", after)}";
    }

    private static async Task<string?> StopAsync()
    {
        string file = NewFile();
        await using Session session = await StartAsync(file, "install-package", "install", null);
        await session.UntilAsync(one => one.Paused.Length == 5, "five paused");
        // The cleanup would reach this one after the Stop.
        if (await session.PauseAtAsync("update-servers", "put-back") is { } wrong) return wrong;
        string[] done = session.Log;
        session.Send(new() { Do = "stop" });
        return CleanedUp(await OutcomeAsync(file, 20), "stopped", null, done);
    }

    private static async Task<string?> StopInCleanupAsync()
    {
        string file = NewFile();
        await using Session session = await StartAsync(file, "update-servers", "put-back", null);
        await session.UntilAsync(one => one.Paused.Length == 5, "five paused in their cleanup");
        string[] done = session.Log;
        session.Send(new() { Do = "stop" });
        return CleanedUp(await OutcomeAsync(file, 20), "stopped", null, done);
    }

    private static async Task<string?> StopWithoutWaitsAsync()
    {
        // Many times, because a Stop that comes in the same moment as the pause once let the node run.
        for (int i = 0; i < 20; i++)
        {
            string file = NewFile();
            await using var session = new Session(["price-line", "--result", file]);
            await session.ReadyAsync();
            await session.PauseAtAsync("price-line", "send");
            session.Send(new() { Do = "start" });
            await session.PausedAsync();
            session.Send(new() { Do = "stop" });
            if (await OutcomeAsync(file, 20) is var outcome && outcome.State != "stopped") return $"time {i + 1}: {outcome.State}";
        }
        return null;
    }

    private static async Task<string?> GoneAsync(string how, bool goOn = false)
    {
        string file = NewFile();
        // The terminal client, as a person would have it open. This program is not its Function's parent.
        using Process client = Start(typeof(Session).Assembly.Location, [.. Five, "--result", file, "--lost", goOn ? "go-on" : "stop"], terminal: how == "ctrl-c");
        await client.StandardInput.WriteAsync("pause install-package/install\nstart\n");
        await client.StandardInput.FlushAsync();
        var done = new List<string>();
        for (int paused = 0; paused < 5;)
        {
            string line = await client.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(60)) ?? throw new InvalidOperationException("The client ended by itself.");
            if (line.StartsWith("paused before")) paused++;
            if (line.StartsWith("  . ")) done.Add(line[4..]);
        }
        if (how == "killed") client.Kill();
        else if (how == "ctrl-c") await Terminal.CtrlCAsync(client);
        else client.StandardInput.Close();
        string rest = await client.StandardOutput.ReadToEndAsync().WaitAsync(TimeSpan.FromSeconds(20));
        await client.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(20));
        Outcome outcome = await OutcomeAsync(file, 20);
        if (how == "input ends" && (client.ExitCode != 0 || rest.Split("back").Length != 6 || !rest.TrimEnd().EndsWith("stopped"))) return $"the client ended with {client.ExitCode} and showed: {rest}";
        if (await StillThereAsync(outcome.ProcessId)) return "the process of the Function did not end";
        if (!goOn) return CleanedUp(outcome, "stopped", "the client is gone", [.. done]);
        return outcome.Alone == "the client is gone" ? Compare(await AloneAsync(false, Five), outcome, eachServer: true) : $"{outcome.State}, {outcome.Alone}";
    }

    private static async Task<bool> StillThereAsync(int id)
    {
        for (int i = 0; i < 100; i++)
        {
            try { using var process = Process.GetProcessById(id); if (process.HasExited) return false; }
            catch (Exception error) when (error is ArgumentException or InvalidOperationException) { return false; }
            await Task.Delay(100);
        }
        return true;
    }

    private static async Task<string?> KillBeforeStartAsync()
    {
        string file = NewFile();
        using Process client = Start(typeof(Session).Assembly.Location, [.. Five, "--result", file]);
        await client.StandardInput.WriteAsync("pause install-package/install\nremove nothing/here\n");
        await client.StandardInput.FlushAsync();
        while (await client.StandardOutput.ReadLineAsync() is { } line && !line.StartsWith("There is no node")) { }
        client.Kill();
        await client.WaitForExitAsync();
        Outcome outcome = await OutcomeAsync(file, 20);
        return outcome is { State: "stopped", Alone: "the client is gone", Log: [] } ? null : $"{outcome.State}, {outcome.Alone}, {outcome.Log.Length} actions";
    }

    private static async Task<string?> SilentAsync()
    {
        string file = NewFile();
        await using var session = new Session([.. Five, "--result", file, "--silence", "4000"], quiet: true);
        await session.ReadyAsync();
        if (await session.PauseAtAsync("install-package", "install") is { } wrong) return wrong;
        session.Send(new() { Do = "start" });
        await session.UntilAsync(one => one.Paused.Length == 5, "five paused");
        string[] done = session.Log;
        return CleanedUp(await OutcomeAsync(file, 20), "stopped", "the client is silent", done);
    }

    private static async Task<string?> NonsenseAsync()
    {
        string file = NewFile();
        await using Session session = await StartAsync(file, "install-package", "install", null);
        await session.UntilAsync(one => one.Paused.Length == 5, "five paused");
        string[] done = session.Log;
        session.SendLine("{ go");
        return CleanedUp(await OutcomeAsync(file, 20), "stopped", "the client is gone", done);
    }

    private static async Task<string?> DeafAsync()
    {
        string file = NewFile();
        await using var session = new Session(["talk", "--wait", "0", "--result", file], deaf: true);
        session.Send(new() { Do = "start" });
        Outcome outcome = await OutcomeAsync(file);
        return outcome is { State: "done", Alone: null, Log.Length: 50_000 } ? null : $"{outcome.State}, {outcome.Alone}, {outcome.Log.Length} lines";
    }

    private static async Task<string?> DeafPauseAsync()
    {
        string file = NewFile();
        await using var session = new Session([.. Five, "--result", file, "--longest-pause", "8000"], deaf: true);
        // It cannot wait for an answer.
        session.Send(new() { Do = "pause", Function = "install-package", Node = "install" });
        session.Send(new() { Do = "start" });
        Outcome outcome = await OutcomeAsync(file);
        // Longer than the silence that is allowed. All five were paused before their first package was installed.
        if (outcome.Milliseconds < 8000) return $"it ended after {outcome.Milliseconds} ms";
        return CleanedUp(outcome, "stopped", "a pause took longer than 8 seconds", [.. outcome.Log.Where(line => !line.EndsWith(" back"))]) ?? (outcome.Log.Any(line => line.Contains("installed")) ? "a package was installed" : null);
    }

    private static async Task<string?> LongestPauseAsync()
    {
        string file = NewFile();
        await using Session session = await StartAsync(file, "install-package", "install", null, "--longest-pause", "3000");
        await session.UntilAsync(one => one.Paused.Length == 5, "five paused");
        string[] done = session.Log;
        return CleanedUp(await OutcomeAsync(file, 20), "stopped", "a pause took longer than 3 seconds", done);
    }

    private static async Task<string?> LeaveAsync()
    {
        string file = NewFile();
        await using (Session session = await StartAsync(file, "install-package", "install", null))
        {
            await session.UntilAsync(one => one.Paused.Length == 5, "five paused");
            session.Send(new() { Do = "leave" });
            await session.UntilAsync(one => one.Finished is not null, "the end");
            // Nobody answers any more, so the client must not wait for it.
            if (await session.AskAsync(new() { Do = "now" }) != "The Function has ended.") return "a question after the end was answered";
        }
        return await AsWithoutAsync(file);
    }
}
