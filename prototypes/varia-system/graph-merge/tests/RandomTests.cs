using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge.Tests;

/// <summary>
/// Small random graphs that two people change at random, with the editor of S0-05 and by hand in the text. A merged file must say
/// what the oracle expects, and swapping the two people must give the same bytes or the same questions.
/// </summary>
static class RandomTests
{
    /// <summary>Longer runs found faults of the merge with these. They are tried each time.</summary>
    static readonly int[] Found = [11441, 25577, 200008861, 200026221, 300000711, 300012995];

    /// <summary>With isKeeping, some containers keep going after a failure, some hand out values, and each side can change that and take a value from further back.</summary>
    public static void Run(Cases cases, int count, int first, bool isKeeping = false)
    {
        cases.Run(isKeeping ? "random edits with Keep going" : "random edits on both sides", () =>
        {
            int files = 0, asked = 0, more = 0;
            string? failed = null;
            var lowest = int.MaxValue;
            Parallel.ForEach(Enumerable.Range(first, count).Union(isKeeping ? [] : Found), seed =>
            {
                try { One(seed); }
                // The same seed is reported every time, whichever thread was first.
                catch (Exception error) { lock (cases) if (seed < lowest) (lowest, failed) = (seed, error.Message); }
            });
            Check.That(failed == null, failed!);
            Console.WriteLine($"Random edits{(isKeeping ? " with Keep going" : "")}: {files} files, {asked} with questions, {more} of these only because of what the two versions mean together");
            Check.That(files > count / 4 && asked > count / 20 && more > count / 50, "Too few files or questions to say anything");

            void One(int seed)
            {
                var (origin, yours, theirs, what) = Make(seed, null, isKeeping);
                string Say(string text) => $"Graph {seed}, {what}: {text}\n--- base\n{origin}\n--- yours\n{yours}\n--- theirs\n{theirs}";
                MergeResult result;
                try { result = Merger.Merge(origin, yours, theirs); } catch (Exception error) { throw new CheckFailed(Say(error.ToString())); }
                var swapped = Merger.Merge(origin, theirs, yours);
                Check.That(result.Text == swapped.Text, Say($"The other way round it is another file\n--- merged\n{result.Text}\n--- swapped\n{swapped.Text}"));
                Check.That(result.Questions.Select(question => question.Swapped).SequenceEqual(swapped.Questions), Say($"The other way round it asks something else\n{string.Join("\n", result.Questions)}\n---\n{string.Join("\n", swapped.Questions)}"));
                foreach (var (mine, other, only) in new[] { (yours, origin, yours), (origin, theirs, theirs), (yours, yours, yours) })
                {
                    var alone = Merger.Merge(origin, mine, other);
                    Check.That(alone.Text == only, Say($"Only one side changed something, and that did not come out\n{string.Join("\n", alone.Questions)}\n{alone.Text}"));
                }
                Page a = new(origin), b = new(yours), c = new(theirs);
                if (result.Text == null)
                {
                    Interlocked.Increment(ref asked);
                    if (result.Questions.All(question => question.Merged != null)) Interlocked.Increment(ref more);
                    foreach (var question in result.Questions.Where(question => question.Key.EndsWith(" note", StringComparison.Ordinal))) Check.That(question.Merged == null, Say($"It asks about a note that only one side changed: {question}"));
                    return;
                }
                Interlocked.Increment(ref files);
                List<string> faults;
                try { faults = Oracle.Faults(a, b, c, new Page(result.Text)); } catch (Exception error) { throw new CheckFailed(Say($"{error}\n--- merged\n{result.Text}")); }
                Check.That(faults.Count == 0, Say($"{string.Join("\n", faults)}\n--- merged\n{result.Text}"));
            }
        });
    }

    /// <summary>
    /// The sample of S0-05 has what the small graphs lack, such as raw strings, texts over several lines and block comments. The oracle
    /// cannot read these, so here only the bytes count.
    /// </summary>
    public static void OnTheSample(Cases cases, int count) => cases.Run("random edits on the sample", () =>
    {
        int files = 0;
        for (var seed = 0; seed < count; seed++)
        {
            var (origin, yours, theirs, what) = Make(seed, Sample.Nightly);
            MergeResult result = Merger.Merge(origin, yours, theirs), swapped = Merger.Merge(origin, theirs, yours);
            Check.That(result.Text == swapped.Text && result.Questions.Select(question => question.Swapped).SequenceEqual(swapped.Questions), $"Seed {seed}, {what}: the other way round it is another result");
            foreach (var (mine, other, only) in new[] { (yours, origin, yours), (origin, theirs, theirs), (yours, yours, yours) })
            {
                var alone = Merger.Merge(origin, mine, other);
                Check.That(alone.Text != null, $"Seed {seed}, {what}: only one side changed something, and it asked {string.Join("\n", alone.Questions)}");
                Check.Same(only, alone.Text!, $"Seed {seed}, {what}, only one side");
            }
            if (result.Text == null) continue;
            files++;
            // A line without a name that all three have is still there, only its indentation may be another one.
            ILookup<string, string> Lines(string text) => text.Split('\n').Select(line => line.Trim()).Where(line => !line.Contains("from=", StringComparison.Ordinal) && !line.StartsWith("after ", StringComparison.Ordinal) && !line.StartsWith('}')).ToLookup(line => line);
            ILookup<string, string>[] all = [Lines(origin), Lines(yours), Lines(theirs)];
            var now = Lines(result.Text);
            foreach (var line in all[0]) Check.That(now[line.Key].Count() >= all[1][line.Key].Count() + all[2][line.Key].Count() - line.Count(), $"Seed {seed}, {what}: a line is gone: {line.Key}\n{result.Text}");
            // Every text over several lines still has its value.
            HashSet<string> Texts(string text) => [.. new GraphFile(KdlReader.Read(text)).Root.WithAllInside.SelectMany(item => item.Settings).SelectMany(setting => setting.Entries).Select(entry => entry.Value.Text).Where(value => value.Contains('\n'))];
            Check.That(Texts(result.Text).IsSubsetOf(Texts(yours).Union(Texts(theirs))), $"Seed {seed}, {what}: a text over several lines changed");
        }
        Console.WriteLine($"On the sample: {files} files, {count - files} with questions");
        Check.That(files > count / 2, "Too few files to say anything");
    });

    /// <summary>The same edits in Git, judged by the oracle.</summary>
    public static void BesideGit(int count)
    {
        var table = new SortedDictionary<string, int>(StringComparer.Ordinal);
        for (var seed = 0; seed < count; seed++)
        {
            var (origin, yours, theirs, _) = Make(seed);
            if (yours == origin || theirs == origin || yours == theirs) continue;
            var (text, asks) = Git.Merge(origin, yours, theirs);
            var git = asks ? "asks" : IsRight(origin, yours, theirs, text) ? "right" : "wrong";
            var merged = Merger.Merge(origin, yours, theirs).Text;
            var here = merged == null ? "asks" : IsRight(origin, yours, theirs, merged) ? "right" : "wrong";
            var key = $"Git {git}, this merge {here}";
            table[key] = table.GetValueOrDefault(key) + 1;
        }
        foreach (var (key, times) in table) Console.WriteLine($"{times,6} {key}");
    }

    static bool IsRight(string origin, string yours, string theirs, string merged)
    {
        try { return Oracle.Faults(new(origin), new(yours), new(theirs), new(merged)).Count == 0; } catch (Exception) { return false; }
    }

    // --- Making the three files ---

    static IEnumerable<string> PathFrom(this GraphItem item) => item.Parent is { IsRoot: false, Name: not null } parent ? parent.PathFrom().Append(item.Name!) : [item.Name!];

    static readonly string[] Names = ["a", "b", "c", "d", "e-f", "eF"], Variables = ["low", "e-f"];

    static (string Origin, string Yours, string Theirs, string What) Make(int seed, string? sample = null, bool isKeeping = false)
    {
        var random = new Random(seed);
        // Every second graph is tiny, so that the two sides meet more often, and every fifth one has mostly Data Flows that read Stages.
        var maker = new Maker(random, seed % 2 == 0, seed % 5 == 0);
        var origin = sample ?? maker.Graph();
        // This has its own random numbers, so that the graphs without it stay as they are.
        var other = new Random(~seed);
        if (isKeeping) origin = HandOut(HandOut(KeepGoing(KeepGoing(origin, other), other), other, maker), other, maker);
        var what = new List<string>();
        string Side(string mark)
        {
            var text = isKeeping && other.Next(2) == 0 ? KeepGoing(origin, other) : origin;
            if (text != origin) what.Add($"{mark}: Keep going");
            if (isKeeping && other.Next(3) == 0) { text = HandOut(text, other, maker); what.Add($"{mark}: hand out"); }
            if (isKeeping && other.Next(3) == 0) { text = FromFurtherBack(text, other); what.Add($"{mark}: from further back"); }
            for (var i = random.Next(1, 4); i > 0; i--)
            {
                var (now, done) = Edit(text, origin, random, mark, maker);
                if (now == text) continue;
                // What S0-05 would refuse to open is no version to merge.
                try
                {
                    var graph = new GraphFile(KdlReader.Read(now));
                    var problems = graph.Problems;
                    if (problems.Any(problem => problem.Key.StartsWith(GraphFile.SameId, StringComparison.Ordinal))) continue;
                    // The reader does not see a circle over a Stage. Nothing in it could run, so nobody would leave it like that.
                    // A container has one catch and one finally at most.
                    if (graph.Root.WithAllInside.Any(box => box.Items.Where(item => item.IsLane).GroupBy(lane => lane.Word).Any(same => same.Count() > 1))) continue;
                    var seen = problems.Where(problem => problem.Key.StartsWith("circle", StringComparison.Ordinal)).SelectMany(problem => problem.Key.Split(' ', ',')).ToHashSet();
                    if (sample == null && new Page(now).InCircle.Any(id => !seen.Contains(id))) continue;
                } catch (Exception error) when (error is KdlException or GraphEditException) { continue; }
                text = now;
                what.Add($"{mark}: {done}");
            }
            return text;
        }
        return (origin, Side("y"), Side("t"), string.Join(", ", what));
    }

    /// <summary>A container that did not keep going does now, or the other way round.</summary>
    static string KeepGoing(string text, Random random)
    {
        var lines = text.Split('\n').ToList();
        var boxes = Enumerable.Range(0, lines.Count).Where(i => lines[i].EndsWith('{') && lines[i].TrimStart().Split(' ')[0] is "graph" or "sequence" or "for-each").ToList();
        var at = boxes[random.Next(boxes.Count)];
        if (lines[at + 1].EndsWith(" keep-going #true", StringComparison.Ordinal)) lines.RemoveAt(at + 1);
        else lines.Insert(at + 1, $"{lines[at][..(lines[at].Length - lines[at].TrimStart().Length)]}  keep-going #true");
        return string.Join('\n', lines);
    }

    /// <summary>A graph, sequence or loop hands out a value of a step in it, or a variable.</summary>
    static string HandOut(string text, Random random, Maker maker)
    {
        var boxes = new GraphFile(KdlReader.Read(text)).Items.Where(item => item.IsRoot || item.Word is "sequence" or "for-each").ToList();
        var box = boxes[random.Next(boxes.Count)];
        var known = box.WithAllInside.Where(item => item.Word == "step" && item.Name != null).Select(item => PathIn(item, box)).OfType<string>().Concat(box.Settings.Where(node => node.Name == "var").Select(node => node.Arguments.First().Value.Text)).ToList();
        var lines = text.Split('\n').ToList();
        var at = lines.FindIndex(line => line.EndsWith($" id={box.Id} {{", StringComparison.Ordinal));
        if (known.Count == 0 || at < 0) return text;
        lines.Insert(at + 1, $"{lines[at][..(lines[at].Length - lines[at].TrimStart().Length)]}  {(box.Word == "for-each" ? "result" : "output")} {maker.Tag()} from={known[random.Next(known.Count)]}");
        return string.Join('\n', lines);
    }

    /// <summary>The path of the step from that container. Null if it stands in a lane or in something without a name.</summary>
    static string? PathIn(GraphItem step, GraphItem box)
    {
        var path = step.Name + ".x";
        for (var at = step.Parent!; at != box; at = at.Parent!) { if (at.IsLane || at.Name == null) return null; path = $"{at.Name}.{path}"; }
        return path;
    }

    /// <summary>A line no longer reads a step, but what that step reads itself, if the same name leads there.</summary>
    static string FromFurtherBack(string text, Random random)
    {
        var page = new Page(text);
        var all = page.Reads.Where(use => use.Block.Property("from") == use.Path && use.Means.Split(' ') is [_, "step", ..])
            .SelectMany(use => page.Reads.Where(back => back.Block.Owner.Id == use.Means.Split(' ')[0] && back.Block != use.Block && back.Kind is "from" or "rows" && back.Means.Length > 0 && back.Kind == use.Kind && page.Means(use.Block, back.Path, use.Kind == "rows" ? "wire" : use.Kind) == back.Means).Select(back => (use, back))).ToList();
        if (all.Count == 0) return text;
        var (line, from) = all[random.Next(all.Count)];
        var lines = text.Split('\n');
        lines[line.Block.Number] = lines[line.Block.Number].Replace($"from={line.Path}", $"from={from.Path}");
        return string.Join('\n', lines);
    }

    static readonly string[] Kinds = ["move", "wrap", "unwrap", "delete", "rename", "rename variable", "add", "add between", "connect", "connect rows", "disconnect", "note", "set", "remove", "condition", "rename by hand", "swap", "comment", "tool", "variable", "lane", "loose", "loop", "closing", "brace", "write", "condition of a container", "indentation", "transaction", "read a value", "read a Stage", "column"];

    static (string Text, string What) Edit(string text, string origin, Random random, string mark, Maker maker)
    {
        var editor = new GraphEditor(KdlText.Encode(text), () => $"{mark}{maker.Next()}");
        var kind = Kinds[random.Next(Kinds.Length)];
        var items = editor.Graph.Items.Skip(1).ToList();
        if (items.Count == 0) return (text, kind);
        GraphItem one = items[random.Next(items.Count)], box = Any(editor.Graph.Items.Where(item => item.HoldsItems))!;
        var id = one.Id!;
        var beside = one.Parent!.Items.Where(item => !item.IsLane && (item == one || random.Next(3) == 0)).Select(item => item.Id!).ToList();
        var lines = text.Split('\n').ToList();
        T? Any<T>(IEnumerable<T> all) => all.OrderBy(_ => random.Next()).FirstOrDefault();
        var sampleOnly = text.Contains("nightly-close", StringComparison.Ordinal);
        string Name() => Names[random.Next(Names.Length)];
        int Line(Func<string, bool> which) => Any(Enumerable.Range(0, lines.Count).Where(i => which(lines[i].Trim()))) is var i && i > 0 && which(lines[i].Trim()) ? i : -1;
        bool IsSetting(string line) => (line.Contains(" v", StringComparison.Ordinal) || line.Contains(" tag=v", StringComparison.Ordinal)) && !line.Contains("id=", StringComparison.Ordinal) && !line.StartsWith("//", StringComparison.Ordinal);
        string ByHand(int at, Func<string, string> change) { if (at < 0) return text; lines[at] = change(lines[at]); return string.Join('\n', lines); }
        var known = Names.Concat(Variables).Distinct().ToList();
        string Space(string line) => line[..(line.Length - line.TrimStart().Length)];
        // A path is mostly made of any names. This is one that leads to a step, often from outside its container.
        string Path() => random.Next(3) == 0 && Any(items.Where(item => item.Name != null)) is { } to ? string.Join('.', to.PathFrom().Append("x")) : maker.Path(known);
        try
        {
            switch (kind)
            {
                case "move": editor.Move(id, new GraphSpot(box.Id!)); break;
                case "wrap": editor.Wrap(beside, new NewItem(random.Next(4) == 0 ? "for-each" : "sequence", random.Next(3) == 0 ? Name() : "w", [], [])); return (System.Text.RegularExpressions.Regex.Replace(editor.Text, @"for-each (\S+) id", "for-each $1 in=\"low\" id"), kind);
                case "unwrap": if (one.IsContainer) editor.Unwrap(id); break;
                case "delete": editor.Delete(id); break;
                case "rename": editor.Rename(id, random.Next(2) == 0 ? "z" : Name()); break;
                case "rename variable": if (Any(editor.Graph.Items.SelectMany(item => item.Settings.Where(node => node.Name == "var").Select(node => (item.Id, Name: node.Arguments.First().Value.Text)))) is { Id: not null } variable) editor.RenameDeclaration(new GraphAddress(variable.Id, "var", variable.Name), "least"); break;
                case "add":
                {
                    var added = editor.Add(new GraphSpot(box.Id!), new NewItem(box.Word == "dataflow" ? random.Next(3) == 0 ? "stage" : "step" : "step", random.Next(3) == 0 ? mark : Name(), [], [])).NewId!;
                    editor.SetSetting(new GraphAddress(added, "bind", maker.Tag()), NewValue.From(Path()));
                    if (box.Word != "dataflow" && Any(box.Items.Where(item => !item.IsLane && item.Name != null)) is { } from) editor.Connect(from.Id!, added);
                    break;
                }
                case "add between":
                {
                    if (Any(editor.Graph.Uses.Where(use => use.IsOrderWire && use.Target?.Item?.Parent == use.Owner.Parent)) is not { } wire) break;
                    var (from, to) = (wire.Target!.Item!.Id!, wire.Owner.Id!);
                    var added = editor.Add(new GraphSpot(wire.Owner.Parent!.Id ?? wire.Owner.Parent.Parent!.Id!, wire.Owner.Parent.IsLane ? wire.Owner.Parent.Word : null, from), new NewItem("step", mark + "m", [], [])).NewId!;
                    editor.Disconnect(from, to);
                    editor.Connect(from, added);
                    editor.Connect(added, to);
                    break;
                }
                case "connect": if (Any(one.Parent.Items.Where(item => !item.IsLane && item != one && item.Name != null)) is { } source && one.Parent.Word != "dataflow") editor.Connect(source.Id!, id, random.Next(3) == 0 ? "any" : "success"); break;
                case "connect rows": if (one.Parent.Word == "dataflow" && Any(one.Parent.Items.Where(item => item != one)) is { } row) editor.ConnectRows(row.Id!, "rows", id); break;
                case "disconnect": if (Any(editor.Graph.Uses.Where(use => use.IsWire && use.Target?.Item != null)) is { } cut) editor.Disconnect(cut.Target!.Item!.Id!, cut.Owner.Id!); break;
                case "note": editor.SetNote(new GraphAddress(id), random.Next(4) == 0 ? null : $"note {mark}{maker.Next()}"); break;
                case "set": return (ByHand(Line(line => line.StartsWith("bind", StringComparison.Ordinal) || line.StartsWith("map", StringComparison.Ordinal)), line => random.Next(4) == 0 ? line[..line.IndexOf('=')].Replace(" from", " value").Replace("map", "bind") + $"=\"{maker.Code(known)}\"" : line[..line.IndexOf('=')].Replace(" value", " from") + $"={Path()}"), kind);
                case "remove": { var at = Line(IsSetting); if (at > 0) lines.RemoveAt(at); return (string.Join('\n', lines), kind); }
                case "condition": return (ByHand(Line(line => line.StartsWith("after ", StringComparison.Ordinal)), line => line[..line.IndexOf('=')] + (random.Next(2) == 0 ? "=any" : "=failure")), kind);
                case "rename by hand": return (ByHand(Line(line => line.Contains(" id=", StringComparison.Ordinal) && !line.StartsWith("if ", StringComparison.Ordinal) && !line.StartsWith("while ", StringComparison.Ordinal) && !line.StartsWith("graph ", StringComparison.Ordinal)), line => { var words = line.TrimStart().Split(' '); words[1] = Name(); return line[..(line.Length - line.TrimStart().Length)] + string.Join(' ', words); }), kind);
                case "swap": { var at = Line(IsSetting); if (at > 0 && IsSetting(lines[at + 1].Trim()) && !lines[at].Contains('{') && !lines[at + 1].Contains('{')) (lines[at], lines[at + 1]) = (lines[at + 1], lines[at]); return (string.Join('\n', lines), kind); }
                case "comment": return (ByHand(Line(line => IsSetting(line) || line.StartsWith("step ", StringComparison.Ordinal) || line.StartsWith("after ", StringComparison.Ordinal)), line => (line.IndexOf(" //", StringComparison.Ordinal) is var at && at > 0 ? line[..at] : line) + $" // {mark}{maker.Next()}"), kind);
                case "tool": return (ByHand(Line(line => line.Contains(" tool=", StringComparison.Ordinal)), line => line.Replace("tool=t", "tool=" + mark)), kind);
                case "variable":
                    var opening = Line(line => line.EndsWith('{') && (line.StartsWith("graph", StringComparison.Ordinal) || line.StartsWith("sequence", StringComparison.Ordinal) || line.StartsWith("for-each", StringComparison.Ordinal)));
                    if (opening < 0) return (text, kind);
                    var space = lines[opening][..(lines[opening].Length - lines[opening].TrimStart().Length)];
                    var declared = $"{space}  var {Variables[random.Next(Variables.Length)]} value=1";
                    // The oracle cannot tell two lines apart that are the same. CheckTests has a case for these.
                    if (lines.Skip(opening + 1).TakeWhile(line => !line.StartsWith(space + "}", StringComparison.Ordinal)).Any(line => line.StartsWith(declared, StringComparison.Ordinal))) return (text, kind);
                    return (ByHand(opening, line => $"{line}\n{declared}"), kind);
                case "lane": return (ByHand(Line(line => line.StartsWith("} // ", StringComparison.Ordinal) && line.Length > 5), line => { var before = line[..(line.Length - line.TrimStart().Length)]; return $"{before}  {(random.Next(2) == 0 ? "catch" : "finally")} {{\n{before}    step {Name()} id={mark}{maker.Next()} {{\n{before}      bind {maker.Tag()} from={maker.Path(known)}\n{before}    }}\n{before}  }}\n{line}"; }), kind);
                case "loop": return (ByHand(Line(line => line.StartsWith("sequence ", StringComparison.Ordinal)), line => line.Replace("sequence ", "for-each ").Replace(" id=", " in=\"rows\" id=")), kind);
                // Only the closing line: another comment there, or another indentation.
                case "closing": return (ByHand(Line(line => line.StartsWith("} // ", StringComparison.Ordinal)), line => line[..(line.IndexOf('}') + 1)] + (random.Next(3) == 0 ? "" : $" // {(random.Next(2) == 0 ? "end" : Name())}")), kind);
                case "brace": return (ByHand(Line(line => line.StartsWith('}')), line => random.Next(2) == 0 ? line.TrimStart() : "    " + line), kind);
                // Another indentation of one line.
                case "indentation": return (ByHand(Line(line => IsSetting(line) || line.StartsWith("after ", StringComparison.Ordinal) || line.StartsWith("step ", StringComparison.Ordinal)), line => random.Next(2) == 0 ? line.TrimStart() : "    " + line), kind);
                case "write":
                {
                    var at = Line(line => line.StartsWith("step ", StringComparison.Ordinal) && line.EndsWith('{'));
                    if (at < 0) return (text, kind);
                    // The merge knows the only into of a step by its word, and the oracle knows it by its tag. So it may not go and come back with another one.
                    var step = lines[at].Split(' ').First(word => word.StartsWith("id=", StringComparison.Ordinal));
                    bool Fills(IEnumerable<string> all) => all.SkipWhile(line => !line.TrimStart().StartsWith("step ", StringComparison.Ordinal) || !line.Split(' ').Contains(step)).Skip(1).TakeWhile(line => !line.TrimStart().StartsWith("step ", StringComparison.Ordinal)).Any(line => line.TrimStart().StartsWith("into ", StringComparison.Ordinal));
                    if (Fills(lines) || Fills(origin.Split('\n'))) return (text, kind);
                    return (ByHand(at, line => $"{line}\n{Space(line)}  into {Variables[random.Next(Variables.Length)]} tag={maker.Tag()}"), kind);
                }
                // A new value of a step that this one already waits for, as a person would add it.
                case "read a value":
                {
                    if (sampleOnly || Any(items.Where(item => item.Word == "step" && item.Parent!.Word != "dataflow")) is not { } reader) break;
                    var page = new Page(text);
                    if (Any(items.Where(item => item.Word == "step" && item != reader && item.Name != null && item.Parent!.Word != "dataflow" && page.Waits(page.Items[reader.Id!], item.Id!) == 2)) is not { } from) break;
                    editor.SetSetting(new GraphAddress(reader.Id!, "bind", maker.Tag()), NewValue.From(string.Join('.', from.PathFrom().Append("x"))));
                    break;
                }
                case "read a Stage":
                {
                    if (Any(items.Where(item => item.Word == "stage" && item.Name != null)) is not { } stage || Any(items.Where(item => item.Word == "step" && item.Parent!.Word == "dataflow" && item.Parent != stage.Parent)) is not { } reader) break;
                    var at = lines.FindIndex(line => line.Contains($" id={reader.Id} {{", StringComparison.Ordinal));
                    if (at < 0) break;
                    var wire = $"{Space(lines[at])}  in rows from={string.Join('.', stage.PathFrom())}.rows";
                    if (lines[at + 1].TrimStart().StartsWith("in rows", StringComparison.Ordinal)) lines[at + 1] = wire;
                    else if (!reader.Settings.Exists(node => node.Name == "in")) lines.Insert(at + 1, wire);
                    return (string.Join('\n', lines), kind);
                }
                case "column": return (ByHand(Line(line => line.StartsWith("column ", StringComparison.Ordinal)), line => $"{line}\n{Space(line)}column {maker.Tag()} from={maker.Path(known)}"), kind);
                // The steps in a sequence succeed only together now.
                case "transaction":
                {
                    var at = Line(line => line.StartsWith("sequence ", StringComparison.Ordinal) && line.EndsWith('{'));
                    if (at < 0) return (text, kind);
                    // As above, the only one of a sequence is known by its word and by its tag.
                    var sequence = lines[at].Split(' ').First(word => word.StartsWith("id=", StringComparison.Ordinal));
                    bool Has(string[] all) => Array.FindIndex(all, line => line.Split(' ').Contains(sequence)) is >= 0 and var from && Array.FindIndex(all, from, line => line.StartsWith(Space(all[from]) + "  one-transaction ", StringComparison.Ordinal)) is >= 0 and var there && there < Array.FindIndex(all, from, line => line.StartsWith(Space(all[from]) + "}", StringComparison.Ordinal));
                    if (Has([.. lines]) || Has(origin.Split('\n'))) return (text, kind);
                    return (ByHand(at, line => $"{line}\n{Space(line)}  one-transaction {maker.Tag()}"), kind);
                }
                // A sequence becomes a container without a name.
                case "condition of a container":
                {
                    var at = Line(line => line.StartsWith("sequence ", StringComparison.Ordinal));
                    if (at < 0) return (text, kind);
                    var word = random.Next(2) == 0 ? "if" : "while";
                    var end = lines.FindIndex(at, line => line.StartsWith(Space(lines[at]) + "}", StringComparison.Ordinal));
                    if (end > 0 && random.Next(3) > 0) lines[end] = $"{Space(lines[at])}}} // {word}";
                    return (ByHand(at, line => $"{Space(line)}{word} \"{maker.Code(known)}\"{line[line.IndexOf(" id=", StringComparison.Ordinal)..]}"), kind);
                }
                case "loose": return (ByHand(Line(line => line.StartsWith("step ", StringComparison.Ordinal)), line => $"{line[..(line.Length - line.TrimStart().Length)]}// loose {mark}{maker.Next()}\n\n{line}"), kind);
            }
        }
        catch (GraphEditException) { }
        return (editor.Text, kind);
    }

    /// <summary>Writes a graph with one statement on each line, which the oracle can read.</summary>
    sealed class Maker(Random random, bool tiny, bool hasStages)
    {
        int ids, values;
        /// <summary>The paths of the Stages so far, from the graph itself.</summary>
        readonly List<string> stages = [];

        public int Next() => ++ids;
        public string Tag() => $"v{++values}";
        public string Graph() => "graph g id=g1 {\n" + Block(0, "  ", []) + "}\n";
        public string Path(IReadOnlyList<string> known) => string.Join('.', Enumerable.Range(0, random.Next(1, 4)).Select(i => i == 0 && random.Next(10) > 0 && known.Count > 0 ? known[random.Next(known.Count)] : Names[random.Next(Names.Length)]));
        // In C# a name has no dash.
        public string Code(IReadOnlyList<string> known) => Path(known).Replace("e-f", "eF") + (random.Next(2) == 0 ? "" : " + " + Path(known).Replace("e-f", "eF"));

        string Note(string space) => random.Next(5) == 0 ? $"{space}// note {Next()}\n" : "";

        string Block(int depth, string space, IReadOnlyList<string> around, bool isFlow = false, string path = "")
        {
            var text = "";
            var here = new List<string>();
            if (random.Next(3) == 0) { var name = Variables[random.Next(Variables.Length)]; here.Add(name); text += $"{space}var {name} value=1\n"; }
            var steps = Names.Except(random.Next(6) == 0 ? here : [.. here, .. around]).OrderBy(_ => random.Next()).Take(tiny ? 2 : random.Next(2, 5)).ToList();
            here.AddRange(steps);
            List<string> known = [.. around, .. here], before = [];
            foreach (var name in steps)
            {
                var word = isFlow ? random.Next(hasStages ? 2 : 4) == 0 ? "stage" : "step" : hasStages && depth < 2 && random.Next(2) == 0 ? "dataflow" : depth < (tiny ? 1 : 2) ? random.Next(9) switch { 0 => "for-each", 1 or 2 => "sequence", 3 => "dataflow", 4 => "if", _ => "step" } : "step";
                if (random.Next(8) == 0) text += $"\n{space}// loose {Next()}\n\n";
                else if (random.Next(5) == 0) text += "\n";
                text += $"{Note(space)}{space}{word}{word switch { "if" => $" \"{Code(known)}\"", "for-each" => $" {name} in=\"{Code(known)}\"", "step" => $" {name} tool=t{random.Next(3)}", _ => " " + name }} id=i{Next()} {{\n";
                var inner = space + "  ";
                if (!isFlow) foreach (var from in before.Where(_ => random.Next(2) == 0)) text += $"{Note(inner)}{inner}after {from} on={(random.Next(4) switch { 0 => "failure", 1 => "any", _ => "success" })}\n";
                else if (word == "step" && stages.Where(stage => !stage.StartsWith(path, StringComparison.Ordinal)).ToList() is { Count: > 0 } filled && random.Next(2) == 0) text += $"{inner}in rows from={filled[random.Next(filled.Count)]}.rows\n";
                else if (before.Count > 0 && random.Next(3) > 0) text += $"{Note(inner)}{inner}in rows from={before[random.Next(before.Count)]}.rows\n";
                if (word is "step" or "stage") for (var i = random.Next(0, 4); i > 0; i--) text += Setting(inner, known);
                else text += Block(depth + 1, inner, known, word == "dataflow", word == "if" ? "?" : $"{path}{name}.");
                if (word == "stage" && !path.Contains('?')) stages.Add(path + name);
                if (word is "sequence" or "for-each" && random.Next(4) == 0) text += $"{Note(inner)}{inner}finally {{\n{Block(3, inner + "  ", known)}{inner}}}\n";
                text += $"{space}}}{(word is "step" or "stage" ? "" : " // " + (word == "if" ? word : name))}\n";
                if (word != "if") before.Add(name);
            }
            return text;
        }

        string Setting(string space, IReadOnlyList<string> known)
        {
            var tag = Tag();
            return Note(space) + random.Next(8) switch
            {
                0 => $"{space}undoes {Path(known)} {Path(known)} tag={tag}\n",
                1 => $"{space}map {tag} from={Path(known)}\n",
                2 or 3 => $"{space}bind {tag} value=\"{Code(known)}\"\n",
                7 => $"{space}into {Variables[random.Next(Variables.Length)]} tag={tag}\n",
                4 => $"{space}attach {tag} {{\n{space}  column {Tag()} from={Path(known)}\n{space}  column {Tag()} from={Path(known)}\n{space}}}\n",
                _ => $"{space}bind {tag} from={Path(known)}\n"
            };
        }
    }
}
