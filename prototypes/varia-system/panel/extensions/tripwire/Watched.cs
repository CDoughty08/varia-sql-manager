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

/// <summary>Every answer of this one is wrong in its shape, and nothing in the build says so.</summary>
[Step("Careless step", Icon = "eye")]
public sealed class Careless
{
    [Choices(nameof(Nothing)), Label("No answer")]
    public string? First { get; set; }

    [Choices(nameof(Holes)), Label("Holes in the answer")]
    public string? Second { get; set; }

    [Choices(nameof(Noise)), Label("Something between the answers")]
    public string? Third { get; set; }

    [Button("Write the text", nameof(Fill))]
    public string? Text { get; set; }

    [Describe(nameof(None), nameof(Text))]
    public ColumnMap? Map { get; set; }

    public static Task<ChoicePage> Nothing(Draft<Careless> now, Search search, CancellationToken stop) => Task.FromResult<ChoicePage>(null!);
    public static Task<ChoicePage> Holes(Draft<Careless> now, Search search, CancellationToken stop) => Task.FromResult(new ChoicePage([null!]));
    public static Task<ChoicePage> Noise(Draft<Careless> now, Search search, CancellationToken stop)
    {
        using var output = Console.OpenStandardOutput();
        output.Write("null\n"u8);
        output.Flush();
        return Task.FromResult(new ChoicePage([new("late")]));
    }
    public static Task<Change> Fill(Draft<Careless> now, CancellationToken stop) => Task.FromResult(new Change(5, "Done."));
    public static Task<Columns> None(Draft<Careless> now, CancellationToken stop) => Task.FromResult<Columns>(null!);

    [Sample("Lines")]
    public static Task<Sample> Lines(Draft<Careless> now, CancellationToken stop) => Task.FromResult(new Sample(["One", "Two"], [new(1, "a", ["a"])]));

    [View("Code", "plaintext")]
    public static Task<Shown> Code(Draft<Careless> now, CancellationToken stop) => Task.FromResult<Shown>(null!);
}
