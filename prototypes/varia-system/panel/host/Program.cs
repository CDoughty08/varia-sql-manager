// The process that runs the code of one extension: dotnet Host.dll <extension.dll>
// One request per line comes in, and one answer per line goes out. The app starts it when a list, a view or the columns
// are asked for, and ends it when a request takes too long.
using System.Collections.Concurrent;
using System.Reflection;
using System.Runtime.Loader;
using System.Text;
using System.Text.Json;
using Panel.Sdk;

// The console of Windows has another encoding than the app.
var questions = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
// What the extension prints must not land between the answers.
var answers = new StreamWriter(Console.OpenStandardOutput()) { AutoFlush = true };
Console.SetOut(Console.Error);
var extension = new Lazy<Assembly>(() => new ExtensionContext(Path.GetFullPath(args[0])).Load());
var running = new ConcurrentDictionary<int, CancellationTokenSource>();

while (questions.ReadLine() is { } line)
{
    var request = JsonDocument.Parse(line).RootElement;
    var id = request.GetProperty("id").GetInt32();
    if (request.TryGetProperty("cancel", out _)) { if (running.TryGetValue(id, out var asked)) asked.Cancel(); continue; }
    var stop = running[id] = new CancellationTokenSource();
    _ = Task.Run(async () =>
    {
        object answer;
        try { answer = new { id, result = await Run(request, stop.Token) }; }
        catch (Exception error) { answer = new { id, error = (error is TargetInvocationException { InnerException: { } inner } ? inner : error).Message }; }
        running.TryRemove(id, out _);
        var text = JsonSerializer.Serialize(answer, JsonSerializerOptions.Web);
        lock (answers) answers.WriteLine(text);
    });
}

async Task<object?> Run(JsonElement request, CancellationToken stop)
{
    var step = extension.Value.GetType(request.GetProperty("step").GetString()!, throwOnError: true)!;
    var method = step.GetMethod(request.GetProperty("method").GetString()!, BindingFlags.Public | BindingFlags.Static) ?? throw new MissingMethodException("This build of the extension does not have the method that the panel asked for.");
    var draft = Activator.CreateInstance(typeof(Draft<>).MakeGenericType(step), request.GetProperty("draft"))!;
    object?[] arguments = request.TryGetProperty("search", out var search) ? [draft, search.Deserialize<Search>(JsonSerializerOptions.Web), stop] : [draft, stop];
    var task = (Task)method.Invoke(null, arguments)!;
    await task;
    return task.GetType().GetProperty("Result")!.GetValue(task);
}

/// <summary>Finds the packages of the extension beside it, and shares only the SDK with this process.</summary>
internal sealed class ExtensionContext(string path) : AssemblyLoadContext("extension")
{
    private readonly AssemblyDependencyResolver resolver = new(path);
    public Assembly Load() => LoadFromAssemblyPath(path);
    protected override Assembly? Load(AssemblyName name) => name.Name == typeof(StepAttribute).Assembly.GetName().Name ? null : resolver.ResolveAssemblyToPath(name) is { } found ? LoadFromAssemblyPath(found) : null;
    protected override nint LoadUnmanagedDll(string name) => resolver.ResolveUnmanagedDllToPath(name) is { } found ? LoadUnmanagedDllFromPath(found) : 0;
}
