// A made-up step with other settings than the real one. It shows that the panel was not written for one step.
using System.Globalization;
using Panel.Sdk;

namespace Parcels;

public enum Paper { Small, Medium, Large, [Label("Two on one sheet")] Double, [Label("Roll without end")] Roll }

[Step("Print parcel labels", Icon = "tag", Help = "Prints one label for each parcel.")]
public sealed class PrintLabels
{
    [Section("Printer"), Choices(nameof(Printers)), Help("Where the labels come out.")]
    public required string Printer { get; set; }

    [Default(Paper.Medium)]
    public Paper Paper { get; set; }

    [ShowIf(nameof(Paper), Parcels.Paper.Double, Parcels.Paper.Roll), Label("Cut after each label"), Default(true)]
    public bool Cut { get; set; }

    [Section("Label"), Label("Greeting"), Default("Vi ses på Øya")]
    public string? Greeting { get; set; }

    [Label("Template"), Code("json"), Needed, Help("The layout of one label.")]
    public string? Template { get; set; }

    [Label("What is printed where"), Describe(nameof(Fields))]
    public ColumnMap? Places { get; set; }

    [Label("Sort by"), ColumnsOf(nameof(Places))]
    public string[]? SortBy { get; set; }

    [Section("Limits"), Label("Give up after"), Default("5 min"), Help("How long one label may take.")]
    public TimeSpan GiveUp { get; set; }

    [Fixed("The printer was bought for this number."), Default(1), Range(1, 9)]
    public int Copies { get; set; }

    public static Task<ChoicePage> Printers(Draft<PrintLabels> now, Search search, CancellationToken stop)
    {
        if (search.Text == "broken") throw new InvalidOperationException("The list of printers is out of paper.");
        var skip = int.Parse(search.After ?? "0", CultureInfo.InvariantCulture);
        var found = Enumerable.Range(1, 250).Select(number => $"Printer {number:000}").Where(name => name.Contains(search.Text, StringComparison.OrdinalIgnoreCase)).Skip(skip).ToList();
        return Task.FromResult(new ChoicePage([.. found.Take(100).Select(name => new Choice(name, "Hall 3"))], found.Count > 100 ? $"{skip + 100}" : null));
    }

    public static Task<Columns> Fields(Draft<PrintLabels> now, CancellationToken stop) =>
        Task.FromResult(new Columns([new("Name", "text"), new("Street", "text"), new("Remark", "text", WhenEmpty: "nothing"), new("Printed at", "time", Closed: "The printer writes it")]));

    [View("What the printer gets", "json")]
    public static Task<Shown> Request(Draft<PrintLabels> now, CancellationToken stop)
    {
        var printer = now.Known(s => s.Printer, out var name) ? name : $"«Printer: {now.Instead(s => s.Printer)}»";
        var limit = now.Known(s => s.GiveUp, out var time) ? time.TotalSeconds.ToString(CultureInfo.InvariantCulture) : $"\"«Give up after: {now.Instead(s => s.GiveUp)}»\"";
        return Task.FromResult(new Shown($$"""{ "printer": "{{printer}}", "seconds": {{limit}} }""", now.Written(s => s.Printer) is null ? [] : [printer]));
    }
}
