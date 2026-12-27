using System.Diagnostics;
using System.Text.Json;
using Varia.Proof.DebugNodes;

// Runs one Function with made-up data and writes down what became of it.
//   run <function> --result <file> [--client] [--wait <ms>] [--at-once <n>] [--limit <ms>] [--lost stop|go-on]
//                  [--silence <ms>] [--longest-pause <ms>] [--others go-on|hold] [--clocks stand-still|go-on]
//   measure

if (args is ["measure"]) { Measure.Print(); return 0; }
string? Option(string name) => Array.IndexOf(args, $"--{name}") is var at and >= 0 ? args[at + 1] : null;
TimeSpan Milliseconds(string name, int otherwise) => TimeSpan.FromMilliseconds(int.Parse(Option(name) ?? $"{otherwise}"));

using var stop = new CancellationTokenSource();
#if STOPS
ClientLines? client = null;
NodeDebugger debugger;
if (args.Contains("--client"))
{
    // Only the lines of the client may go to the standard output.
    Console.SetOut(TextWriter.Null);
    var settings = new DebugSettings { HoldOthers = Option("others") == "hold", ClocksGoOn = Option("clocks") == "go-on", LongestPause = Milliseconds("longest-pause", 1_800_000) };
    client = new([PriceLine.Map, UpdateServers.Map, InstallPackage.Map, CountParts.Map, AddUp.Map], settings, Milliseconds("silence", 5000), Option("lost") == "go-on", stop);
    debugger = client.Debugger;
}
else debugger = new(new(), stop, _ => { }, _ => { });
var world = new World(Milliseconds("wait", 20)) { Logged = text => client?.Send(new() { Kind = "log", Text = text }) };
var run = new Run(stop.Token) { At = new At(debugger) };
if (client is not null) await client.Started;
#else
var world = new World(Milliseconds("wait", 20));
var run = new Run(stop.Token);
#endif

string state, result = "";
long begin = Stopwatch.GetTimestamp();
try
{
    stop.Token.ThrowIfCancellationRequested();
    result = await Examples.RunAsync(args[1], world, int.Parse(Option("at-once") ?? "5"), Milliseconds("limit", 600_000), run);
    state = "done";
}
catch (OperationCanceledException) when (stop.IsCancellationRequested) { state = "stopped"; }
catch (OperationCanceledException) { state = "failed: a time limit ended it"; }
catch (Exception error) { state = $"failed: {error.Message}"; }

string? alone = null;
#if STOPS
alone = client?.Alone;
#endif
string outcome = JsonSerializer.Serialize(new { State = state, Result = result, world.Log, world.OutOfRotation, world.MostAtOnce, Alone = alone, Environment.ProcessId, Milliseconds = Stopwatch.GetElapsedTime(begin).TotalMilliseconds });
string file = Option("result")!;
// Complete or not there: another process waits for it.
File.WriteAllText(file + ".new", outcome);
File.Move(file + ".new", file, overwrite: true);
#if STOPS
client?.Finish(new() { Kind = "finished", Text = state, Error = result });
#endif
// The threads of a client that no longer answers may still be in a read.
Environment.Exit(0);
return 0;
