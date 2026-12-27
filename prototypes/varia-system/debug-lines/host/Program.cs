using System.Text.Json;
using Varia.Proof.DebugLines;
using Varia.Proof.Extensions;

// Stands for the process that runs an execution. It compiles, loads and runs what the test asks for, one JSON line each,
// and answers each with one JSON line. It knows nothing of a debugger.
var loaded = new Dictionary<string, Extension>();
var web = new JsonSerializerOptions(JsonSerializerDefaults.Web);
Say(new { number = 0, text = Environment.ProcessId.ToString() });
while (await Console.In.ReadLineAsync() is { } line)
{
    Order order = JsonSerializer.Deserialize<Order>(line, web)!;
    // Not awaited: while a run is paused, this loop goes on.
    _ = Task.Run(async () =>
    {
        try { Say(new { number = order.Number, text = order.Do == "load" ? await LoadAsync(order) : await RunAsync(order) }); }
        catch (Exception error) { Say(new { number = order.Number, error = error.Message }); }
    });
}

// An extension that was changed is loaded into the same process beside the old one, as in S0-08.
async Task<string> LoadAsync(Order order)
{
    Extension[] below;
    lock (loaded) below = [.. order.BuildsOn.Select(id => loaded[id])];
    CompileResult made = await Compiler.CompileAsync(new CompileRequest
    {
        Name = order.Name!, Sources = [order.Source!], Output = order.Folder!, BuildsOn = [.. below.Select(extension => extension.Folder)],
        Shared = [typeof(IStep).Assembly.Location], Debug = !order.Optimized
    });
    if (!made.Succeeded) throw new InvalidOperationException(string.Join(Environment.NewLine, made.Errors));
    Extension extension = Extension.Load(order.Folder!, below, [typeof(IStep).Assembly]);
    lock (loaded) loaded.Add(order.Id, extension);
    return extension.Assembly.Location;
}

async Task<string> RunAsync(Order order)
{
    Extension extension;
    lock (loaded) extension = loaded[order.Id];
    var step = (IStep)Activator.CreateInstance(extension.Assembly.GetTypes().Single(type => type.IsAssignableTo(typeof(IStep))))!;
    return await step.RunAsync(order.Input!);
}

void Say(object answer) { lock (loaded) Console.WriteLine(JsonSerializer.Serialize(answer)); }

/// <param name="Id">The name that this version of the extension has here. Its assembly always has <paramref name="Name"/>.</param>
internal sealed record Order(int Number, string Do, string Id, string? Name, string? Source, string? Folder, string? Input, bool Optimized)
{
    public string[] BuildsOn { get; init; } = [];
}
