using System.Diagnostics;

namespace Varia.Proofs.GraphFiles.Tests;

/// <summary>
/// 200 random edits in a row, of every kind. What each may not change is checked after each, by meaning and by lines, on a text
/// that is read again. Then all of them are taken back and done again. Who names whom comes from the same reader of the graph as in
/// the editor, so a word that it does not know as a name is not noticed here. The single edits have a case for each such word.
/// </summary>
static class RandomTests
{
    const int Edits = 200, Least = 50;
    static readonly string[] Kinds = ["set", "add setting", "remove setting", "add", "delete", "rename", "connect", "disconnect", "move", "wrap", "unwrap", "paste", "note", "rename parameter", "set parameter"];

    public static void Run(Cases cases, int rows)
    {
        var counts = Kinds.ToDictionary(kind => kind, _ => (Done: 0, Refused: 0));
        foreach (var (name, make) in new (string, Func<string, string>)[] { ("the sample", text => text), ("the sample with odd spacing", ReaderTests.Decorated) })
            cases.Run($"{rows} times {Edits} random edits in a row on {name}, with undo and redo", () =>
            {
                for (var seed = 0; seed < rows; seed++)
                {
                    var text = make(Sample.Read("nightly-close.graph"));
                    if (seed % 2 == 1) text = "\uFEFF" + text.Replace("\n", "\r\n");
                    try { OneRow(text, seed, counts); }
                    catch (Exception error) when (error is not CheckFailed) { throw new CheckFailed($"Row {seed}: {error}"); }
                }
            });
        cases.Run($"{rows * 500} single edits on small graphs with variables and loops: each value means the same, or is in the result", () => SmallGraphs.Run(rows * 500));
        cases.Run("every kind of edit was among them", () =>
        {
            foreach (var (kind, (done, refused)) in counts) Console.WriteLine($"  {kind,-18}{done,6} done {refused,6} refused");
            Check.That(counts.All(kind => kind.Value.Done >= Least), "Too few of " + string.Join(", ", counts.Where(kind => kind.Value.Done < Least).Select(kind => kind.Key)));
        });
    }

    static void OneRow(string text, int seed, Dictionary<string, (int Done, int Refused)> counts)
    {
        var random = new Random(seed);
        var n = 0;
        var editor = new GraphEditor(KdlText.Encode(text), () => $"n{++n}");
        var history = new List<byte[]> { editor.Bytes };
        while (history.Count <= Edits)
        {
            var kind = Kinds[random.Next(Kinds.Length)];
            var before = editor.Text;
            var state = new State(editor);
            var what = "";
            try
            {
                if (Try(editor, kind, random, history.Count, out what) is not { } touched) continue;
                if (editor.Text == before) continue;
                try { state.Compare(new State(editor), kind, touched); }
                catch (CheckFailed error) { throw new CheckFailed($"Row {seed}, edit {history.Count}, {kind} {what}: {error.Message}"); }
                counts[kind] = (counts[kind].Done + 1, counts[kind].Refused);
                history.Add(editor.Bytes);
            }
            catch (GraphEditException)
            {
                counts[kind] = (counts[kind].Done, counts[kind].Refused + 1);
                Check.That(editor.Text == before, $"Row {seed}: a refused edit changed the text: {kind} {what}");
            }
        }
        for (var i = Edits; i > 0; i--) { Check.Same(history[i], editor.Bytes, $"Row {seed}, after {i} edits"); editor.Undo(); }
        Check.Same(KdlText.Encode(text), editor.Bytes, $"Row {seed}, all undone");
        Check.That(!editor.CanUndo, "There is more to undo than was done");
        for (var i = 1; i <= Edits; i++) { editor.Redo(); Check.Same(history[i], editor.Bytes, $"Row {seed}, edit {i} done again"); }
        // Back and forth from the middle, where places from an earlier text would be wrong.
        for (int i = 0, at = Edits; i < 200; i++)
        {
            if (random.Next(2) == 0 && at > 0) { editor.Undo(); at--; } else if (at < Edits) { editor.Redo(); at++; }
            Check.Same(history[at], editor.Bytes, $"Row {seed}, back and forth");
        }
    }

    /// <summary>Does one edit and returns the ids that it may change, or null if this one makes no sense here.</summary>
    static HashSet<string>? Try(GraphEditor editor, string kind, Random random, int number, out string what)
    {
        var graph = editor.Graph;
        T Any<T>(IReadOnlyList<T> list) => list[random.Next(list.Count)];
        var items = graph.Items.Skip(1).ToList();
        var item = Any(items);
        var id = item.Id!;
        what = id;
        var boxes = graph.Items.Where(one => one.HoldsItems).ToList();
        var lines = item.Settings.Where(node => node.Name is not ("after" or "in") && node.Entries.Count == 1).ToList();
        var node = lines.Count > 0 ? Any(lines) : null;
        var address = node == null || item.Settings.Count(one => one.Name == node.Name) > 1 ? null : new GraphAddress(id, node.Name);
        NewValue value = random.Next(5) switch { 0 => NewValue.Text("a \"b\" \\ c"), 1 => NewValue.Text($"line {number}\n\n  \tline 2 \\ \n\"\"\""), 2 => NewValue.Code($"x + {number}"), 3 => NewValue.Number(number.ToString()), _ => NewValue.From("region") };
        GraphSpot Spot()
        {
            var box = Any(boxes);
            var inside = box.Items.Where(one => !one.IsLane).ToList();
            var lane = box.Items.FirstOrDefault(one => one.IsLane && one.Items.Count > 0);
            return random.Next(4) switch { 0 when inside.Count > 0 => new(box.Id!, Behind: Any(inside).Id), 1 => new(box.Id!, First: true), 2 when lane != null => new(box.Id!, lane.Word), _ => new(box.Id!) };
        }
        switch (kind)
        {
            case "set": if (address == null) return null; editor.SetSetting(address, value); return [id];
            case "add setting": editor.SetSetting(new GraphAddress(id, $"extra{number}"), value); return [id];
            case "remove setting": if (address == null) return null; editor.SetSetting(address, null); return [id];
            case "add":
                editor.Add(Spot(), random.Next(3) == 0 ? new NewItem("sequence", $"box{number}", [], []) : new NewItem("step", $"step{number}", [("tool", NewValue.Word("sql.run"))], random.Next(2) == 0 ? [] : [new("query", null, value)]));
                return [];
            // Few, and small ones, or soon nothing is left to edit.
            case "delete": if (item.WithAllInside.Count() > 3 || items.Count < 50) return null; editor.Delete(id); return [];
            case "rename": editor.Rename(id, $"name-{number}"); return [id];
            case "connect": { var other = Any(item.Parent!.Items); if (other.Id == null) return null; editor.Connect(id, other.Id, random.Next(2) == 0 ? "success" : "any"); return []; }
            case "disconnect": { var wires = graph.Uses.Where(use => (use.IsOrderWire || use.IsRowWire) && use.Target?.Item != null).ToList(); if (wires.Count < 20) return null; var wire = Any(wires); editor.Disconnect(wire.Target!.Item!.Id!, wire.Owner.Id!); return []; }
            case "move": editor.Move(id, Spot()); return [];
            case "wrap":
            {
                var beside = item.Parent!.Items.Where(one => !one.IsLane).ToList();
                var at = beside.IndexOf(item);
                if (at < 0) return null;
                var chosen = random.Next(3) == 0 ? beside.Where(one => one == item || random.Next(4) == 0) : beside.Skip(at).Take(random.Next(1, 4));
                editor.Wrap(chosen.Select(one => one.Id!).ToList(), random.Next(4) == 0 ? new NewItem("if", null, [("", NewValue.Text("a > \"b\""))], []) : new NewItem("sequence", $"box{number}", [], random.Next(2) == 0 ? [] : [new("title", null, NewValue.Text("T"))]));
                return [];
            }
            case "unwrap": { var some = items.Where(one => one.IsContainer).ToList(); if (some.Count < 8) return null; what = Any(some).Id!; editor.Unwrap(what); return []; }
            case "paste":
            {
                if (items.Count > 110) return null;
                var beside = item.Parent!.Items.Where(one => one == item || !one.IsLane && random.Next(5) == 0).Select(one => one.Id!).ToList();
                editor.Paste(Spot(), editor.Copy(beside));
                return [];
            }
            case "note":
            {
                var text = random.Next(3) switch { 0 => null, 1 => $"Note {number}", _ => $"Note {number}\n\n  more" };
                var place = random.Next(2) == 0 || node == null || address == null ? new GraphAddress(id) : address;
                editor.SetNote(place, text);
                Check.That(editor.NoteOf(place) == text, "The note is not the one that was set");
                return [id];
            }
            case "rename parameter": { var some = graph.Root.Settings.Where(one => one.Name is "parameter" or "var").ToList(); var one = Any(some); editor.RenameDeclaration(new GraphAddress(graph.Root.Id!, one.Name, one.Arguments.First().Value.Text), $"value-{number}"); return []; }
            default: editor.SetProperty(new GraphAddress(graph.Root.Id!, "parameter", graph.Root.Settings.First(one => one.Name == "parameter").Arguments.First().Value.Text), "default", NewValue.Number(number.ToString())); return [graph.Root.Id!];
        }
    }

    /// <summary>What a graph means at one moment, step by step, with ids in place of names.</summary>
    sealed class State
    {
        readonly GraphFile graph;
        readonly string text;
        readonly Func<KdlNode, string?> noteOf;
        readonly Dictionary<KdlEntry, GraphUse> uses;

        public State(GraphEditor editor)
        {
            (graph, text) = (editor.Graph, editor.Text);
            var reader = new GraphEditor(editor.Bytes);
            // Its own reading of the text, so that nothing the editor remembers is trusted.
            Check.That(ReaderTests.Describe(reader.Graph.Document.Nodes) == ReaderTests.Describe(graph.Document.Nodes), "The editor remembers something else than the file says");
            graph = reader.Graph;
            noteOf = reader.NoteOf;
            uses = graph.Uses.ToDictionary(use => use.Entry, ReferenceEqualityComparer.Instance as IEqualityComparer<KdlEntry>);
        }

        HashSet<string> Ids => graph.Items.Select(item => item.Id!).ToHashSet();

        static string? Meant(GraphUse use) => use.Target is not { } target ? null : target.Item?.Id ?? $"{target.Scope.Id ?? target.Scope.Parent!.Id}/{target.Scope.Settings.Where(node => node.Name is "parameter" or "var" or "input").ToList().IndexOf(target.Node)}";

        /// <summary>One line for each thing in a step that an edit elsewhere must leave alone. Values that name something carry its id.</summary>
        List<string> Item(string id, ISet<string> gone)
        {
            var item = graph.Item(id);
            var found = new List<string> { $"{item.Word} note={noteOf(item.Node)}" };
            found.AddRange(item.Node.Entries.Where((entry, i) => !entry.Disabled && !(i == 0 && item.Name != null)).Select(entry => Entry(entry, gone)));
            foreach (var setting in item.Settings.Where(node => node.Name is not ("after" or "in"))) Add(setting, "");
            return found;

            void Add(KdlNode node, string inside)
            {
                var declares = node.Name is "parameter" or "var" or "input";
                found.Add($"{inside}{node.Name} {string.Join(' ', node.Entries.Where((entry, i) => !entry.Disabled && !(declares && i == 0)).Select(entry => Entry(entry, gone)))} note={noteOf(node)}");
                foreach (var child in node.Children) Add(child, inside + "  ");
            }
        }

        string Entry(KdlEntry entry, ISet<string> gone)
        {
            var value = $"{entry.Key}={entry.Value.Kind}:{entry.Value.Text}";
            if (!uses.TryGetValue(entry, out var use)) return value;
            if (Meant(use) is not { } id || gone.Contains(id)) return $"{entry.Key}=a name";
            var rest = entry.Value.Text[string.Join('.', use.Path.Select(step => step.Name)).Length..];
            return $"{entry.Key}={id}{rest}";
        }

        /// <summary>a.b.c where a holds no b: only the container is found, so the name says nothing any more.</summary>
        static bool HalfFound(GraphUse use) => use.Target?.Item is { IsContainer: true } box && !box.Word.StartsWith("for-each", StringComparison.Ordinal) && use.Entry.Value.Text.Split('.').Length > use.Path.Count;

        List<(string From, string To, string How)> Wires() => graph.Uses.Where(use => (use.IsOrderWire || use.IsRowWire) && use.Target?.Item?.Id != null && use.Owner.Id != null)
            .Select(use => (use.Target!.Item!.Id!, use.Owner.Id!, use.IsRowWire ? $"rows {use.Statement.Arguments.First().Value.Text} {use.Entry.Value.Text[string.Join('.', use.Path.Select(step => step.Name)).Length..]}" : $"on={use.Statement.Property("on")?.Value.Text}")).ToList();

        /// <summary>All comments. One over several lines may have moved, so the space in it does not count.</summary>
        List<string> Comments() => graph.Document.Pieces.Where(piece => piece.Kind is KdlPieceKind.LineComment or KdlPieceKind.BlockComment).Select(piece => string.Join(' ', text[piece.Start..piece.End].Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))).ToList();

        static List<string> Missing(IEnumerable<string> from, IEnumerable<string> to)
        {
            var left = to.GroupBy(one => one).ToDictionary(group => group.Key, group => group.Count());
            return from.Where(one => left.GetValueOrDefault(one) is var count && (count == 0 || (left[one] = count - 1) < 0)).ToList();
        }

        /// <summary>Lines without the space in front, and without empty ones.</summary>
        List<string> Lines() => text.Split('\n').Select(line => line.Trim('\uFEFF', ' ', '\t', '\r')).Where(line => line.Length > 0).ToList();

        public void Compare(State after, string kind, HashSet<string> touched)
        {
            var gone = Ids.Except(after.Ids).ToHashSet();
            var fresh = after.Ids.Except(Ids).ToHashSet();
            Check.That(gone.Count == 0 || kind is "delete" or "unwrap", $"The step {gone.FirstOrDefault()} is gone");
            Check.That(kind is not ("add" or "wrap") || fresh.Count == 1, "Not one new step");
            Check.That(kind is "add" or "wrap" or "paste" || fresh.Count == 0, "There is a new step");

            // Everyone else means the same as before. Only a name that cannot be said from there any more, or can be said again, differs.
            var lost = graph.Uses.Concat(after.graph.Uses).Where(use => use.Target == null || use.Target.Item?.Id is { } target && gone.Contains(target) || HalfFound(use)).Select(use => use.Owner.Id ?? use.Owner.Parent!.Id!).ToHashSet();
            foreach (var id in Ids.Except(gone).Except(touched))
            {
                List<string> was = Item(id, gone), now = after.Item(id, gone);
                if (kind is "move" or "wrap" or "unwrap" or "delete" && lost.Contains(id)) { was = Weaker(was); now = Weaker(now); }
                Check.That(was.SequenceEqual(now), $"{id} changed\n    from {string.Join("\n         ", was.Except(now))}\n    to   {string.Join("\n         ", now.Except(was))}");
            }

            CompareWires(after, kind, gone, fresh);

            List<string> before = Lines(), later = after.Lines(), removed = Missing(before, later), added = Missing(later, before);
            bool Wire(string line) => line.StartsWith("after ", StringComparison.Ordinal) || line.StartsWith("in ", StringComparison.Ordinal) || line.Contains("*/ after") || line.Contains("*/ in") || line.Contains("from=") || line.StartsWith("undoes ", StringComparison.Ordinal) || line.StartsWith("restart-if-changed ", StringComparison.Ordinal);
            // The decorated sample writes "word /* */ argument", so there only the meaning is compared.
            var plain = !text.Contains("/* ~");
            if (plain && kind is "move") Check.That(removed.Concat(added).All(line => Wire(line) || line.StartsWith("//", StringComparison.Ordinal) || Braces(line)), "More than wires and names changed: " + string.Join(" | ", removed.Concat(added).Where(line => !Wire(line))));
            if (plain && kind is "wrap") Check.That(added.Count(line => !Wire(line)) <= 3 && removed.All(line => Wire(line) || line.StartsWith("//", StringComparison.Ordinal)), "More than the new container was written: " + string.Join(" | ", removed.Concat(added).Where(line => !Wire(line))));
            if (plain && kind is "unwrap" or "delete") Check.That(added.All(line => Wire(line) || line.StartsWith('}') || line.EndsWith(" {", StringComparison.Ordinal) && removed.Contains(line[..^2])), "Something new was written: " + string.Join(" | ", added.Where(line => !Wire(line))));
            if (kind is "add" or "add setting" or "paste" or "connect") Check.That(removed.All(line => !line.Contains('{') || later.Any(other => other.StartsWith(line[..^1].TrimEnd(), StringComparison.Ordinal))) && removed.Count <= 1, "A line was changed: " + string.Join(" | ", removed));
            if (kind is "note") Check.That(removed.Concat(added).All(line => line.StartsWith("//", StringComparison.Ordinal)), "More than the note changed");
            if (kind is "remove setting" or "disconnect") Check.That(added.Count == 0, "Something new was written");
            if (kind is "rename" or "rename parameter") Check.That(removed.Count == added.Count && before.Count == later.Count, "A line came or went");

            // No comment is ever lost, except with what it belongs to.
            if (kind is "add" or "add setting" or "connect" or "paste" or "rename parameter") Check.That(Missing(Comments(), after.Comments()).Count == 0, "A comment was lost: " + string.Join(" | ", Missing(Comments(), after.Comments())));
            if (kind is "wrap" or "move" && Wires().Count == after.Wires().Count) Check.That(Missing(Comments(), after.Comments()).Count == 0, "A comment was lost: " + string.Join(" | ", Missing(Comments(), after.Comments())));

            static bool Braces(string line) => line.EndsWith('{') || line.StartsWith('}') || line.StartsWith("step ", StringComparison.Ordinal) || line.StartsWith("sequence ", StringComparison.Ordinal);
            static List<string> Weaker(List<string> lines) => lines.Where(line => !line.Contains("from=") && !line.StartsWith("undoes") && !line.StartsWith("into") && !line.StartsWith("restart")).ToList();
        }

        void CompareWires(State after, string kind, HashSet<string> gone, HashSet<string> fresh)
        {
            var was = Wires();
            var now = after.Wires();
            if (kind is "unwrap" or "delete")
            {
                // Whoever came after a deleted step now comes after what that one came after, if there was one of each.
                static bool Order((string From, string To, string How) wire) => wire.How.StartsWith("on=", StringComparison.Ordinal);
                if (kind is "delete" && was.Where(wire => Order(wire) && gone.Contains(wire.To) && !gone.Contains(wire.From)).ToList() is [var first] && was.Where(wire => Order(wire) && gone.Contains(wire.From) && !gone.Contains(wire.To)).ToList() is [var last])
                    Check.That(now.Contains((first.From, last.To, first.How)), $"{last.To} does not wait for {first.From} {first.How}");
                was = was.Where(wire => !gone.Contains(wire.From) && !gone.Contains(wire.To)).ToList();
                Check.That(was.All(now.Contains), "A wire between others was lost");
                return;
            }
            if (kind is "connect") { Check.That(now.Count == was.Count + 1 && was.All(now.Contains), "Not one new wire"); return; }
            if (kind is "disconnect") { Check.That(now.Count < was.Count && now.All(was.Contains), "Other wires changed"); return; }
            // An order wire ends at the edge of the containers that now hold its ends. Worked out here from where the steps are now.
            var expected = was.Select(wire =>
            {
                if (wire.How.StartsWith("rows", StringComparison.Ordinal)) return wire;
                var item = after.graph.Item(wire.To);
                for (GraphItem? to = item; to != null; to = to.Parent)
                    for (GraphItem? from = after.graph.Item(wire.From); from != null; from = from.Parent)
                        if (from.Parent == to.Parent) return from == to ? default : (from.Id!, to.Id!, wire.How);
                return default;
            }).Where(wire => wire != default).ToHashSet();
            var found = now.Where(wire => !fresh.Contains(wire.To) || kind == "wrap").Where(wire => kind != "paste" || !fresh.Contains(wire.From)).ToHashSet();
            Check.That(found.SetEquals(expected), $"The wires are not right. Missing: {string.Join(", ", expected.Except(found))}. Too many: {string.Join(", ", found.Except(expected))}");
        }
    }
}

/// <summary>
/// The sample has no variables in containers, and no field of a loop's item that is also the name of a step. These graphs have
/// many. What a value means is worked out here and not by the reader of the graph.
/// </summary>
static class SmallGraphs
{
    static readonly string[] Names = ["a", "b", "c", "d", "e", "f"], Variables = ["low", "high"];

    public static void Run(int count)
    {
        int done = 0, listed = 0, items = 0;
        for (var seed = 0; seed < count; seed++)
        {
            var random = new Random(seed);
            var text = Make(random);
            var n = 0;
            var editor = new GraphEditor(KdlText.Encode(text), () => $"new{++n}");
            var before = Meanings(editor.Graph);
            items += before.Values.Count(meaning => meaning.Means.StartsWith("the item", StringComparison.Ordinal));
            var all = editor.Graph.Items.Skip(1).ToList();
            GraphItem one = all[random.Next(all.Count)], box = editor.Graph.Items.Where(item => item.HoldsItems).OrderBy(_ => random.Next()).First();
            GraphEditResult result;
            try
            {
                result = random.Next(5) switch
                {
                    0 or 1 => editor.Move(one.Id!, new GraphSpot(box.Id!, box.Items.Any(item => item.IsLane) && random.Next(3) == 0 ? "finally" : null)),
                    2 => editor.Wrap([one.Id!], new NewItem("sequence", "w", [], [])),
                    3 => one.IsContainer ? editor.Unwrap(one.Id!) : editor.Delete(one.Id!),
                    _ => editor.Rename(one.Id!, "z")
                };
            }
            catch (GraphEditException) { Check.That(editor.Text == text, $"Graph {seed}: a refused edit changed the text"); continue; }
            done++;
            var lines = editor.Text.Split('\n');
            foreach (var (value, now) in Meanings(new GraphEditor(editor.Bytes).Graph))
            {
                var was = before[value];
                if (was == now || was.Means == "") continue;
                Check.That(result.Broken.Any(place => lines[place.Line - 1].Contains($"bind {value} ", StringComparison.Ordinal)), $"Graph {seed}, {editor.LastEdit}: {value} was {was} and is {now}, and nothing says so\n{text}\n{editor.Text}");
                listed++;
            }
        }
        Console.WriteLine($"Small graphs: {done} edits done, {listed} values in the result, {items} fields of a loop's item");
        Check.That(done > count / 2 && listed > count / 20 && items > count / 10, "Too few edits, or too few values that changed, to say anything");
    }

    static string Make(Random random)
    {
        int ids = 0, values = 0;
        return "graph g id=g1 {\n" + Block(0, "  ", []) + "}\n";

        // Names around a block are not used in it again, because hiding one is a problem of the file.
        string Block(int depth, string space, IReadOnlyList<string> around)
        {
            var text = "";
            var free = Variables.Concat(Names).Except(around).ToList();
            var here = new List<string>();
            foreach (var name in free.Intersect(Variables).Where(_ => random.Next(3) == 0)) { here.Add(name); text += $"{space}var {name} value=1\n"; }
            var steps = free.Intersect(Names).OrderBy(_ => random.Next()).Take(random.Next(1, 4)).ToList();
            here.AddRange(steps);
            foreach (var name in steps)
            {
                var word = depth < 3 ? random.Next(5) switch { 0 or 1 => "for-each", 2 => "sequence", _ => "step" } : "step";
                text += $"{space}{word} {name}{(word == "for-each" ? " in=\"list\"" : "")} id=i{++ids} {{\n";
                if (word == "step") for (var i = random.Next(1, 4); i > 0; i--) text += $"{space}  bind v{++values} from={Value([.. around, .. here])}\n";
                else
                {
                    text += Block(depth + 1, space + "  ", [.. around, .. here]);
                    if (random.Next(3) == 0) text += $"{space}  finally {{\n{space}    step last{ids} id=i{++ids} {{\n{space}      bind v{++values} from={Value([.. around, .. here])}\n{space}    }}\n{space}  }}\n";
                }
                text += $"{space}}}{(word == "step" ? "" : " // " + name)}\n";
            }
            return text;
        }

        // Any path will do. It may name a step, a variable, a field of an item, or nothing.
        string Value(IReadOnlyList<string> known) => string.Join('.', Enumerable.Range(0, random.Next(1, 4)).Select(i => i == 0 ? known[random.Next(known.Count)] : Names[random.Next(Names.Length)]));
    }

    /// <summary>What each value names, by an id or a place, and what is left of its path.</summary>
    static Dictionary<string, (string Means, string Behind)> Meanings(GraphFile graph)
    {
        var found = new Dictionary<string, (string, string)>();
        foreach (var step in graph.Items) foreach (var bind in step.Settings.Where(node => node.Name == "bind")) found[bind.Arguments.First().Value.Text] = Meaning(step, bind.Property("from")!.Value.Text.Split('.'));
        return found;

        static (string, string) Meaning(GraphItem step, string[] path)
        {
            for (var scope = step.Parent; scope != null; scope = scope.Parent)
            {
                if (scope.Settings.Any(node => node.Name == "var" && node.Arguments.First().Value.Text == path[0])) return ($"{path[0]} of {scope.Id}", string.Join('.', path[1..]));
                if (scope.Items.Find(item => item.Name == path[0]) is not { } item) continue;
                var at = 1;
                bool IsTheItem() => item.Word == "for-each" && item.Contains(step);
                while (at < path.Length && !IsTheItem() && item.Items.Find(inner => inner.Name == path[at]) is { } next) { item = next; at++; }
                if (IsTheItem()) return ($"the item of {item.Id}", string.Join('.', path[at..]));
                // Outside a loop its name alone means nothing, because there is no current item. Nor does a name that a container does not hold.
                return item.Word == "for-each" || item.Word == "sequence" && at < path.Length ? ("", "") : (item.Id!, string.Join('.', path[at..]));
            }
            return ("", "");
        }
    }
}

/// <summary>How long opening and one edit take. By hand, because a busy machine would spoil it.</summary>
static class Timing
{
    public static void Run()
    {
        var sample = Sample.Read("nightly-close.graph");
        var editor = new GraphEditor(KdlText.Encode(sample));
        while (editor.Graph.Items.Count(item => item.Word is "step" or "stage") < 500) editor.Paste(new GraphSpot(editor.Graph.Root.Id!), editor.Copy(editor.Graph.Root.Items.Where(item => item.Id != null).Take(20).Select(item => item.Id!).ToList()));
        foreach (var text in new[] { sample, editor.Text })
        {
            var bytes = KdlText.Encode(text);
            var one = new GraphEditor(bytes);
            Console.WriteLine($"{one.Graph.Items.Count(item => item.Word is "step" or "stage")} steps, {text.Count(c => c == '\n')} lines, {bytes.Length / 1024} KB");
            Measure("read the text", () => KdlReader.Read(text));
            Measure("open", () => new GraphEditor(bytes));
            var n = 0;
            Measure("change a setting", () => one.SetSetting(new GraphAddress("sm51d", "batch-size"), NewValue.Number((++n).ToString())));
            Measure("rename a step", () => one.Rename("s2w5n", $"last{++n}"));
            Measure("wrap and unwrap", () => one.Unwrap(one.Wrap(["s8r4h", "s9s5i"], new NewItem("sequence", $"box{++n}", [], [])).NewId!));
            Measure("undo and redo", () => { one.Undo(); one.Redo(); });
        }
    }

    static void Measure(string what, Action action)
    {
        for (var i = 0; i < 200; i++) action();
        var times = Enumerable.Range(0, 200).Select(_ => { var start = Stopwatch.GetTimestamp(); action(); return Stopwatch.GetElapsedTime(start).TotalMilliseconds; }).Order().ToList();
        Console.WriteLine($"  {what,-18} middle {times[100]:0.00} ms, longest {times[^1]:0.00} ms");
    }
}
