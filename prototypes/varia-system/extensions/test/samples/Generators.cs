using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Varia.Proof.Shared;

namespace Samples;

public sealed record Row(int Number, string Text);

// Both classes have parts that only the generators of .NET write. Without them this does not compile.
[JsonSerializable(typeof(Row))]
internal sealed partial class RowJson : JsonSerializerContext;

public sealed partial class Generators : ISample
{
    [GeneratedRegex(@"(\d+)\s+(\w+)")]
    private static partial Regex NumberAndWord();

    public string Run(string input)
    {
        Match found = NumberAndWord().Match(input);
        return System.Text.Json.JsonSerializer.Serialize(new Row(int.Parse(found.Groups[1].Value), found.Groups[2].Value), RowJson.Default.Row);
    }
}
