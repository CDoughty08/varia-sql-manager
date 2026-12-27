namespace Varia.Proofs.GraphFiles.Tests;

/// <summary>
/// The lines that an edit may change, written down before it runs. A line is named by how it begins, and must be the only one
/// that does. Everything that is not named here must stay byte for byte.
/// </summary>
sealed class LinePlan(string text)
{
    readonly string[] lines = text.Split('\n')[..^1];
    readonly Dictionary<int, string?> changed = [];
    readonly Dictionary<int, List<string>> behind = [];

    public int At(string begins)
    {
        var found = Enumerable.Range(0, lines.Length).Where(i => lines[i].TrimStart().StartsWith(begins, StringComparison.Ordinal)).ToList();
        return found.Count == 1 ? found[0] : throw new InvalidOperationException($"{found.Count} lines begin with: {begins}");
    }

    /// <summary>The first line that begins like this inside a step or container.</summary>
    public int In(string step, string begins)
    {
        var (first, last) = Block(step);
        for (var i = first; i <= last; i++) if (lines[i].TrimStart().StartsWith(begins, StringComparison.Ordinal)) return i;
        throw new InvalidOperationException($"{step} has no line that begins with: {begins}");
    }

    /// <summary>From the line with a name and { to the one that closes it, found by indentation alone.</summary>
    public (int First, int Last) Block(string begins)
    {
        var first = At(begins);
        var close = lines[first][..^lines[first].TrimStart().Length] + "}";
        for (var i = first + 1; i < lines.Length; i++) if (lines[i] == close || lines[i].StartsWith(close + " ", StringComparison.Ordinal)) return (first, i);
        throw new InvalidOperationException($"{begins} is never closed");
    }

    public LinePlan Change(int line, string from, string to)
    {
        var now = changed.TryGetValue(line, out var earlier) ? earlier! : lines[line];
        if (now.Split(from).Length != 2) throw new InvalidOperationException($"Line {line + 1} does not have this once: {from}");
        changed[line] = now.Replace(from, to);
        return this;
    }

    public LinePlan Remove(int first, int last) { for (var i = first; i <= last; i++) changed[i] = null; return this; }
    public LinePlan Remove(int line) => Remove(line, line);
    public LinePlan Remove((int First, int Last) block, int above = 0) => Remove(block.First - above, block.Last);

    /// <summary>New lines behind a line, also if that one is removed.</summary>
    public LinePlan Add(int line, params string[] added)
    {
        if (!behind.TryGetValue(line, out var list)) behind[line] = list = [];
        list.AddRange(added);
        return this;
    }

    /// <summary>Two more or two less spaces in front of every line that is still there and not empty.</summary>
    public LinePlan Shift(int first, int last, int by)
    {
        for (var i = first; i <= last; i++) if (!changed.TryGetValue(i, out var now) || now != null) changed[i] = Shifted(now ?? lines[i], by);
        return this;
    }

    /// <summary>Takes lines away and puts them behind another line, with other indentation.</summary>
    public LinePlan Move(int first, int last, int to, int by)
    {
        var moved = Enumerable.Range(first, last - first + 1).Where(i => !changed.TryGetValue(i, out var now) || now != null).Select(i => Shifted(changed.GetValueOrDefault(i) ?? lines[i], by)).ToArray();
        return Remove(first, last).Add(to, moved);
    }

    static string Shifted(string line, int by) => line.Length == 0 ? line : by >= 0 ? new string(' ', by) + line : line[..-by].Trim().Length == 0 ? line[-by..] : throw new InvalidOperationException("Too little space to take away: " + line);

    public string[] Copy(int first, int last, int by = 0) => lines[first..(last + 1)].Select(line => Shifted(line, by)).ToArray();

    public string Result() => string.Concat(Enumerable.Range(0, lines.Length).SelectMany(i => (changed.TryGetValue(i, out var now) ? now == null ? [] : [now] : new[] { lines[i] }).Concat(behind.GetValueOrDefault(i) ?? [])).Select(line => line + "\n"));
}
