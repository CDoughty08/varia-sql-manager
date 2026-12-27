// A test extension that leaves a file beside itself as soon as any of its code runs. The first thing that runs in a
// loaded file is its module initializer, before any type of it can be used.
using System.Runtime.CompilerServices;
using Panel.Sdk;

namespace Tripwire;

internal static class Wire
{
#pragma warning disable CA2255 // Meant for apps, but this one has to catch everything.
    [ModuleInitializer]
    internal static void Trip() => File.WriteAllText(typeof(Wire).Assembly.Location + ".ran", "The code of this extension ran.");
#pragma warning restore CA2255
}

[Step("Watched step", Icon = "eye")]
public sealed class Watched
{
    [Choices(nameof(Names)), Help("Opening this list runs code. Nothing else does.")]
    public required string Name { get; set; }

    [Choices(nameof(Never)), Label("Slow list"), Help("Its list never answers and does not stop when asked.")]
    public string? Slow { get; set; }

    [Default("here"), Help("The columns depend on it. Only a change of it may ask for them.")]
    public string? Folder { get; set; }

    [Describe(nameof(Fields), nameof(Folder))]
    public ColumnMap? Map { get; set; }

    public static Task<ChoicePage> Names(Draft<Watched> now, Search search, CancellationToken stop) => Task.FromResult(new ChoicePage([new("one"), new("two")]));

    public static Task<ChoicePage> Never(Draft<Watched> now, Search search, CancellationToken stop) { Thread.Sleep(Timeout.Infinite); throw new InvalidOperationException(); }

    public static Task<Columns> Fields(Draft<Watched> now, CancellationToken stop) => Task.FromResult(new Columns([new("Id", "number")]));

    [View("Text", "plaintext")]
    public static Task<Shown> Text(Draft<Watched> now, CancellationToken stop) => Task.FromResult(new Shown("text", []));
}
