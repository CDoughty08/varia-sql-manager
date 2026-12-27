using System.Text;
using Varia.Proof.DebugNodes;

// The client in the terminal: Client <function> --result <file> [options of the Function's program]
// It takes one command a line. If they come from a file, a command that needs a pause waits for one.

const string Help = """
    pause <function>/<node> [when <C#>]   pause before this node, or only if the condition is true
    remove <function>/<node>              remove a pause
    start                                 begin
    now                                   pause at the next node, wherever that is
    next | into | out                     one node further | into a call | out of this call
    go | go one                           go on: everything | only what you follow
    follow <item>                         follow another item that is paused
    paused                                list what is paused
    calls                                 the calls around this node, with their values
    set <name> = <value>                  change a value
    stop                                  stop the Function. Its cleanup runs
    leave                                 let it run on without pauses
    Ctrl+C, Ctrl+D or Ctrl+Z              end this client. The Function stops and cleans up, or goes on with --lost go-on
    """;

Console.OutputEncoding = new UTF8Encoding(false);
bool script = Console.IsInputRedirected, ending = false;
int followed = 0;
var screen = new Lock();
await using var session = new Session(args);
session.Heard += message => { lock (screen) Print(message); };
await session.ReadyAsync();
if (!script) Console.WriteLine($"{string.Join(", ", session.Functions.Select(one => one.Name))} in process {session.ProcessId}. Type help.");

while (Console.ReadLine() is { } line)
{
    string[] words = line.Split(' ', 2, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
    if (words.Length == 0 || words[0].StartsWith('#')) continue;
    string rest = words.Length > 1 ? words[1] : "";
    bool needsPause = words[0] is "next" or "into" or "out" or "go" or "follow" or "calls" or "set" or "paused";
    if (needsPause && script) await session.PausedAsync();
    if (script) lock (screen) Console.WriteLine($"> {line}");
    if (session.Finished is not null) { Say("The Function has ended."); break; }
    FromRun? here = session.Paused.FirstOrDefault(one => one.Flow == followed) ?? session.Paused.FirstOrDefault();
    if (needsPause && here is null) { Say("Nothing is paused."); continue; }
    switch (words[0])
    {
        case "help": Say(Help); break;
        case "pause" or "remove":
            string[] parts = rest.Split(" when ", 2, StringSplitOptions.TrimEntries), place = parts[0].Split('/', 2);
            if (place.Length < 2) { Say("Write it as <function>/<node>."); break; }
            Say(words[0] == "pause" ? await session.PauseAtAsync(place[0], place[1], parts.Length > 1 ? parts[1] : null) : await session.AskAsync(new() { Do = "remove", Function = place[0], Node = place[1] }));
            break;
        case "start" or "now" or "stop" or "leave": ending |= words[0] is "stop" or "leave"; Say(await session.AskAsync(new() { Do = words[0] })); break;
        case "next" or "into" or "out": followed = here!.Flow; session.Go(words[0], followed); break;
        case "go": session.Go("go", rest == "one" ? here!.Flow : 0); break;
        case "follow":
            if (session.Paused.FirstOrDefault(one => one.Calls!.Any(call => call.Item == rest)) is not { } other) { Say($"{rest} is not paused."); break; }
            followed = other.Flow;
            lock (screen) Print(other);
            break;
        case "paused": foreach (FromRun one in session.Paused) Say($"{(one == here ? "* " : "  ")}{Place(one)}"); break;
        case "calls":
            foreach (PlaceInfo call in here!.Calls!)
            {
                Say($"{call.Function} / {call.Node}{(call.Item is null ? "" : $" [{call.Item}]")}");
                Say(call.Values is null ? "  values not kept: nobody was watching" : string.Join('\n', call.Values.Select(Value)));
            }
            break;
        case "set":
            string[] change = rest.Split('=', 2, StringSplitOptions.TrimEntries);
            Say(change.Length < 2 ? "Write it as set <name> = <value>." : await session.AskAsync(new() { Do = "set", Flow = here!.Flow, Name = change[0], Value = change[1] }));
            break;
        default: Say($"{words[0]} is not known. Type help."); break;
    }
}
// The input has ended, as with Ctrl+D or Ctrl+Z at a terminal. If the Function is paused, nobody can let it go on.
if (script) await session.UntilAsync(one => one.Finished is not null || !ending && one.Paused.Length > 0, "the end");
if (!await session.LeaveAsync()) Say($"The Function is still running, in process {session.ProcessId}.");
return 0;

void Say(string? text) { if (!string.IsNullOrEmpty(text)) lock (screen) Console.WriteLine(text); }

static string Place(FromRun message) => $"{message.Calls![0].Function} / {message.Calls[0].Node}{(message.Calls.FirstOrDefault(call => call.Item is not null) is { } item ? $" [{item.Item}]" : "")} ({message.Why})";
static string Value(ValueInfo value) => $"  {value.Name}{(value.CanChange ? "" : " (read only)")}: {value.Type} = {value.Text}";

static void Print(FromRun message)
{
    if (message.Kind == "paused") Console.WriteLine(string.Join('\n', [$"paused before {Place(message)}", .. message.Calls![0].Values?.Select(Value) ?? []]));
    else if (message.Kind == "log") Console.WriteLine($"  . {message.Text}");
    else if (message.Kind == "finished") Console.WriteLine($"{message.Text}{(string.IsNullOrEmpty(message.Error) ? "" : $": {message.Error}")}");
}
