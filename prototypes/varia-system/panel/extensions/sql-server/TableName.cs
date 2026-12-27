using System.Text;

namespace SqlServer;

/// <summary>Reads and writes the name of a table, with [ ] where a part needs them.</summary>
internal static class TableName
{
    /// <summary><c>dbo.Orders</c>, or with brackets where the name needs them.</summary>
    public static string Show(string schema, string name) => $"{Part(schema)}.{Part(name)}";

    /// <summary>One name in brackets.</summary>
    public static string Bracket(string name) => $"[{name.Replace("]", "]]")}]";

    /// <summary>A typed name with every part in brackets. Anything else than table or schema.table is refused, because
    /// the lists read only the database of the connection.</summary>
    public static string Quote(string typed)
    {
        typed = typed.Trim();
        var parts = new List<string>();
        for (var at = 0; ;)
        {
            var part = new StringBuilder();
            if (at < typed.Length && typed[at] == '[')
            {
                for (at++; ; at++)
                {
                    if (at >= typed.Length) throw Refused(typed);
                    if (typed[at] != ']') part.Append(typed[at]);
                    else if (at + 1 < typed.Length && typed[at + 1] == ']') part.Append(typed[at++]);
                    else { at++; break; }
                }
            }
            else for (; at < typed.Length && IsPlain(typed[at]); at++) part.Append(typed[at]);
            if (part.Length is 0 or > 128) throw Refused(typed);
            parts.Add(Bracket(part.ToString()));
            if (at == typed.Length) break;
            if (typed[at++] != '.' || parts.Count == 2) throw Refused(typed);
        }
        return string.Join('.', parts);
    }

    private static string Part(string name) => name.All(IsPlain) ? name : Bracket(name);
    private static bool IsPlain(char letter) => char.IsLetterOrDigit(letter) || letter is '_' or '@' or '#' or '$';
    private static ArgumentException Refused(string typed) => new($"{typed} is not the name of a table. Write schema.table, with [ ] around a name that has spaces or dots.");
}
