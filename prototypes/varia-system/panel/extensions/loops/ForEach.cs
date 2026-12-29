using Panel.Sdk;

namespace Loops;

public enum WhenOneFails
{
    [Label("Stop the loop"), Help("Items that are running finish, and no new one starts.")] Stop,
    [Label("Keep going"), Help("The other items still run. At the end the loop has failed all the same.")] KeepGoing
}

public enum OnRetry
{
    [Label("Only what is missing"), Help("Items that succeeded are not run again.")] Missing,
    [Label("All of it again")] Everything
}

/// <summary>The settings of the loop. It has no list, check or button of its own, so nothing here ever runs.</summary>
[Step("For each", Icon = "sync", Help = "Runs the steps inside it once for every item of a list.")]
public sealed class ForEach
{
    [Section("What it repeats"), Label("Loop over"), NeverFixed, Help("A list, such as the files that an earlier step found.")]
    public required ItemList Items { get; set; }

    [Label("Call each one"), Default("item"), Fixed("The steps inside use this name."), VariableName, Help("The variable that holds the item in the steps inside.")]
    public required string Item { get; set; }

    [NeverFixed(OnlyCSharp = true, When = "worked out for each item"), WhenEmpty("An item is known by its place in the list."), Help("What history and a retry know an item by, such as file.Path. Two items with the same key are an error.")]
    public string? Key { get; set; }

    [Section("How"), Label("At the same time"), Default(1), Range(1, 1000), Help("How many items may run at once.")]
    public int AtOnce { get; set; }

    [Label("If one fails"), Default(WhenOneFails.Stop)]
    public WhenOneFails Failure { get; set; }

    [Label("Failures allowed"), ShowIf(nameof(Failure), WhenOneFails.KeepGoing), WhenEmpty("no limit"), Range(1, 1_000_000), Help("When more items than this have failed, no new one starts.")]
    public int? MostFailures { get; set; }

    [Label("Time limit for one"), WhenEmpty("none"), Help("An item that takes longer is stopped and has failed.")]
    public TimeSpan? Limit { get; set; }

    [Label("On retry"), Fixed("It decides what is kept."), Default(OnRetry.Missing)]
    public OnRetry Retry { get; set; }
}
