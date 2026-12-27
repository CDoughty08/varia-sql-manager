namespace Varia.Proofs.GraphFiles.Tests;

/// <summary>
/// Small random graphs with everything that the sample has little of: variables in containers, fields of a loop's item that are also
/// the name of a step, long paths, several names on one line, two wires into one input, rows that only their own statement knows,
/// names in a map that may be columns, C#, lanes, Data Flows, wires that name nothing, and files where one name hides another or where
/// two neighbours have the same name. After each edit, every name, wire and comment must be the same as before or stand in the result, and nothing else may stand there. What a line means is worked out here from the text alone, so a
/// fault in the reader of the graph is noticed too.
/// </summary>
static class SmallGraphs
{
    static readonly string[] Names = ["a", "b", "c", "d", "e", "f"], Variables = ["low", "high"];
    static readonly string[] Kinds = ["move", "wrap", "unwrap", "delete", "rename", "rename variable", "remove variable", "add", "paste", "connect", "disconnect"];

    public static void Run(int count)
    {
        var done = Kinds.ToDictionary(kind => kind, _ => 0);
        int broken = 0, code = 0, repaired = 0, wires = 0, comments = 0;
        for (var seed = 0; seed < count; seed++)
        {
            var random = new Random(seed);
            var text = new Maker(random, hides: seed % 4 == 0, twins: seed % 5 == 0).Graph();
            var n = 0;
            var editor = new GraphEditor(KdlText.Encode(text), () => $"new{++n}");
            // The second edit begins with what the first one left behind.
            for (var i = 0; i < 2; i++)
            {
                var before = new Page(editor.Text);
                var kind = Kinds[random.Next(Kinds.Length)];
                GraphEditResult result;
                Asked asked = new();
                try { if (Try(editor, before, kind, random, ref asked) is not { } some) continue; result = some; }
                catch (GraphEditException) { Check.That(editor.Text == before.Text, $"Graph {seed}: a refused edit changed the text"); continue; }
                try { Compare(before, new Page(editor.Text), result, kind, asked); }
                catch (Exception error) { throw new CheckFailed($"Graph {seed}, {editor.LastEdit}: {error.Message}\n{before.Text}\n{editor.Text}"); }
                done[kind]++;
                var after = editor.Text;
                // A step that already stands there is not moved, so there is nothing to undo.
                if (after == before.Text) continue;
                editor.Undo();
                Check.That(editor.Text == before.Text, $"Graph {seed}: the undo gave another text");
                editor.Redo();
                Check.That(editor.Text == after, $"Graph {seed}: the redo gave another text");
            }
        }
        Console.WriteLine($"Small graphs: {string.Join(", ", done.Select(kind => $"{kind.Value} {kind.Key}"))}. Listed: {broken} values, {code} in C#, {wires} wires, {comments} comments. {repaired} values got a new path");
        Check.That(done.Values.All(times => times > count / 100) && new[] { broken, code, repaired, wires, comments }.All(times => times > count / 50), "Too few edits, or too little that changed, to say anything");

        void Compare(Page before, Page after, GraphEditResult result, string kind, Asked asked)
        {
            HashSet<string> was = before.Ids, now = after.Ids;
            // A copy has the ids of the originals in the order of the file, and new ones.
            var copies = kind == "paste" ? now.Except(was).Zip(asked.Copied!).ToDictionary(pair => pair.First, pair => pair.Second) : [];
            var fresh = copies.ToDictionary(pair => pair.Value, pair => pair.Key);

            string Renamed(string meant) => asked.Renamed is { } name ? meant.Replace($"{name.Scope}|var {name.Was}|", $"{name.Scope}|var {name.Now}|") : meant;
            string InCopy(string meant) => fresh.TryGetValue(meant.Split('/', '|')[0], out var copy) ? copy + meant[meant.Split('/', '|')[0].Length..] : meant;
            var old = before.Values.ToDictionary(value => value.Key);
            List<int> changed = [], inCode = [];
            foreach (var value in after.Values)
            {
                // The condition of a new If.
                if (!was.Contains(value.Key.Id) && value.Key.Id != "g1" && !copies.ContainsKey(value.Key.Id)) continue;
                var from = old.GetValueOrDefault(value.Key with { Id = copies.GetValueOrDefault(value.Key.Id, value.Key.Id) });
                if (from == null) throw new CheckFailed($"{value} was not there before");
                string meant = Renamed(before.Meaning(from)), means = after.Meaning(value);
                if (copies.ContainsKey(value.Key.Id)) meant = InCopy(meant);
                if (value.Path != from.Path)
                {
                    Check.That(!value.IsCode && !value.IsMap, $"{value}: C# or what may be a column was changed");
                    Check.That(means == meant, $"{value} was {from.Path} and now means something else");
                    if (kind is not ("rename" or "rename variable")) Check.That(after.Meaning(value with { Path = from.Path }) != meant, $"{value} was changed, but {from.Path} still means the same");
                    repaired++;
                }
                if (means == meant) continue;
                (value.IsCode ? inCode : changed).Add(value.Line);
                if (!value.IsCode && !value.IsMap && after.PathsTo(meant).FirstOrDefault(path => after.Meaning(value with { Path = path }) == meant) is { } better) throw new CheckFailed($"{value} was {from.Path} and could be {better}");
            }
            // A wire in a copy means what the one in the original meant, as a value does. The copied steps themselves keep only wires from each other.
            foreach (var (copy, original) in copies)
            {
                var isInside = copies.Values.Any(other => other != original && before.Inside(original, other));
                var first = before.Wires.Where(wire => wire.Key.Id == original && (isInside || copies.ContainsValue(before.Meaning(wire).Split('|')[0]))).ToList();
                var second = after.Wires.Where(wire => wire.Key.Id == copy).ToList();
                Check.That(first.Select(wire => wire.How).SequenceEqual(second.Select(wire => wire.How)), $"The copy {copy} has other wires than {original}");
                changed.AddRange(first.Zip(second).Where(pair => InCopy(before.Meaning(pair.First)) != after.Meaning(pair.Second)).Select(pair => pair.Second.Line));
            }
            foreach (var value in before.Values) Check.That(!now.Contains(value.Key.Id) || after.Values.Any(other => other.Key == value.Key), $"{value} is gone");
            Same("values", changed, result.Broken);
            Same("names in C#", inCode, result.InCode);
            broken += result.Broken.Count;
            code += result.InCode.Count;

            // Wires, by what they join and not by their text.
            List<(string Wire, Value Value, string Target)> had = before.Wires.Select(wire => (Renamed(before.Wire(wire)), wire, before.Meaning(wire).Split('|')[0])).ToList(), has = after.Wires.Select(wire => (after.Wire(wire), wire, after.Meaning(wire).Split('|')[0])).ToList();
            var gone = Missing(had, has).Where(wire => now.Contains(wire.Value.Key.Id) || wire.Target == "" || now.Contains(wire.Target.Split('/')[0]) || wire.Target == "g1").Where(wire => kind != "delete" || !before.Inside(wire.Value.Key.Id, asked.Id!)).ToList();
            var came = Missing(has, had).Where(wire => was.Contains(wire.Value.Key.Id) || wire.Target != "" && (was.Contains(wire.Target.Split('/')[0]) || wire.Target == "g1")).ToList();
            SameWires("wires that are gone", gone, had, result.Gone.Where(place => place.What.StartsWith("after ", StringComparison.Ordinal) || place.What.StartsWith("in ", StringComparison.Ordinal)));
            SameWires("new wires", came, has, result.NewWires);
            wires += gone.Count + came.Count;
            // A row wire goes only with the step that it came from, or with the disconnect of exactly these two steps.
            if (kind is not ("paste" or "rename variable" or "remove variable")) Check.That(gone.All(wire => !wire.Value.IsRows || wire.Target == "" || kind is "delete" or "unwrap" && before.Inside(wire.Target, asked.Id!) || kind == "disconnect" && FromAsked(before.Meaning(wire.Value)) && wire.Value.Key.Id == asked.To), "Another row wire is gone");
            // The graph itself stands for its variables.
            bool FromAsked(string meaning) => meaning.StartsWith(asked.Id + (asked.Id == "g1" ? "|var " : "||"), StringComparison.Ordinal);
            int Between(Page page) => page.Wires.Count(wire => wire.Key.Id == asked.To && FromAsked(page.Meaning(wire)));
            if (kind == "disconnect") Check.That(came.Count == 0 && gone.Count == Between(before) && Between(after) == 0, "The two steps are not disconnected, or others are");
            // Rows never come from another step after a move. Only a wire that named nothing may find one, and is then in the result.
            if (kind is "move" or "wrap") Check.That(gone.All(wire => !wire.Value.IsRows || wire.Target == ""), "A row wire changed");
            OrderWires(before, after, kind, asked, came.Select(wire => wire.Value).Where(wire => !wire.IsRows).ToList());

            // Comments have a number each, but a copy has the same ones again.
            var left = after.Comments.Select(comment => comment.Text).ToList();
            var lost = before.Comments.Where(comment => kind != "delete" || !before.IsPartOf(comment.Line, asked.Id!)).Select(comment => comment.Text).Where(comment => !left.Remove(comment)).Order().ToList();
            var listed = result.Gone.Where(place => place.What == "comment").ToList();
            Check.That(lost.SequenceEqual(listed.Select(place => place.Text).Order()) && listed.All(place => before.Comments.Contains((place.Text, place.Line))), $"The comments {string.Join(", ", lost)} are gone, and the result lists {string.Join(", ", listed)}");
            comments += lost.Count;
            var dropped = was.Except(now).Where(id => kind != "delete" || !before.Inside(id, asked.Id!)).Where(id => id != asked.Id).ToList();
            Check.That(dropped.All(id => before.IsInLane(id)), "A step is gone: " + string.Join(", ", dropped));
            Same("steps in lanes", dropped.Where(before.IsDirectlyInLane).Select(before.LineOf), result.Gone.Where(place => place.What.Contains(" in ", StringComparison.Ordinal)));
        }
    }

    /// <summary>
    /// Between two neighbours that both stay, an order wire stays, and a new one is only where the edit had to put it. After a move, an
    /// order wire ends at the edge of the containers that now hold its ends. All of this goes by ids, so a wire that says the right
    /// name and leads to another step with that name is noticed.
    /// </summary>
    static void OrderWires(Page before, Page after, string kind, Asked asked, List<Value> came)
    {
        var old = before.Wires.Where(wire => !wire.IsRows).Select(wire => (From: before.Meaning(wire).Split('|')[0], To: wire.Key.Id, Text: before.Wire(wire), wire.Path)).ToList();
        var now = after.Wires.Select(after.Wire).ToHashSet();
        var stay = old.Where(wire => before.AreNeighbours(wire.From, wire.To) && after.Ids.Contains(wire.From) && after.Ids.Contains(wire.To) && after.AreNeighbours(wire.From, wire.To));
        Check.That(stay.All(wire => now.Contains(wire.Text) || kind == "disconnect" && (wire.From, wire.To) == (asked.Id, asked.To)), "An order wire between two steps that stay is gone");
        // One that named nothing may find a step, and one that was no wire between neighbours may lose its step. The result says so.
        came = came.Where(wire => after.Meaning(wire) != "" && !old.Exists(other => other.From == "" && other.Path == wire.Path)).ToList();
        if (kind is "move" or "wrap") { Projected(before, after, came); return; }
        var from = kind == "connect" ? [asked.Id!] : kind is "delete" or "unwrap" ? old.Where(wire => wire.To == asked.Id).Select(wire => wire.From).Concat(before.InsideOf(asked.Id!)).ToHashSet() : new HashSet<string>();
        var to = kind == "connect" ? [asked.To!] : kind is "delete" or "unwrap" ? old.Where(wire => wire.From == asked.Id).Select(wire => wire.To).Concat(before.InsideOf(asked.Id!)).ToHashSet() : new HashSet<string>();
        foreach (var wire in came) Check.That(from.Contains(after.Meaning(wire).Split('|')[0]) && to.Contains(wire.Key.Id), $"The new wire {after.Wire(wire)} was not asked for");
        if (kind == "connect") Check.That(now.Contains($"{asked.To} on=success {asked.Id}||"), "The two steps are not connected");
    }

    static void Projected(Page before, Page after, List<Value> came)
    {
        var expected = new HashSet<string>();
        foreach (var wire in before.Wires.Where(wire => !wire.IsRows))
        {
            var from = before.Meaning(wire).Split('|')[0];
            // One that names nothing, or no neighbour, is not for the edit to move.
            if (from == "" || !before.AreNeighbours(from, wire.Key.Id)) continue;
            if (after.Edge(from, wire.Key.Id) is var (start, end)) expected.Add($"{end} {wire.How} {start}||");
        }
        var found = after.Wires.Select(after.Wire).ToHashSet();
        Check.That(expected.All(found.Contains), "Wires are missing: " + string.Join(", ", expected.Except(found)));
        Check.That(came.All(wire => expected.Contains(after.Wire(wire))), "Wires are new: " + string.Join(", ", came.Select(after.Wire).Except(expected)));
    }

    static void Same(string what, IEnumerable<int> expected, IEnumerable<GraphPlace> listed)
    {
        List<int> lines = expected.Distinct().Order().ToList(), found = listed.Select(place => place.Line).Distinct().Order().ToList();
        Check.That(lines.SequenceEqual(found), $"The {what} that changed are on the lines {string.Join(", ", lines)}, and the result lists {string.Join(", ", found)}");
    }

    /// <summary>Two wires of a step may say the same after an edit. Then it does not matter which of them counts as new.</summary>
    static void SameWires(string what, List<(string Wire, Value Value, string Target)> expected, List<(string Wire, Value Value, string Target)> all, IEnumerable<GraphPlace> listed)
    {
        List<string> wires = expected.Select(wire => wire.Wire).Order().ToList(), found = listed.Select(place => all.Find(wire => wire.Value.Line == place.Line).Wire).Order().ToList();
        Check.That(wires.SequenceEqual(found), $"The {what} are {string.Join(", ", wires)}, and the result lists {string.Join(", ", found)}");
    }

    static List<(string Wire, Value Value, string Target)> Missing(List<(string Wire, Value Value, string Target)> from, List<(string Wire, Value Value, string Target)> to)
    {
        var left = to.Select(wire => wire.Wire).ToList();
        return from.Where(one => !left.Remove(one.Wire)).ToList();
    }

    /// <summary>What the edit was asked for: the step and the one it is disconnected from, the copied steps in the order of the file, or the variable.</summary>
    record struct Asked(string? Id, string? To, List<string>? Copied, (string Scope, string Was, string Now)? Renamed);

    static GraphEditResult? Try(GraphEditor editor, Page page, string kind, Random random, ref Asked asked)
    {
        var items = editor.Graph.Items.Skip(1).ToList();
        if (items.Count == 0) return null;
        GraphItem one = items[random.Next(items.Count)], box = editor.Graph.Items.Where(item => item.HoldsItems).OrderBy(_ => random.Next()).First();
        var id = one.Id!;
        var lane = box.Items.Where(item => item.IsLane).OrderBy(_ => random.Next()).FirstOrDefault();
        var spot = new GraphSpot(box.Id!, lane != null && random.Next(3) == 0 ? lane.Word : null);
        var beside = one.Parent!.Items.Where(item => !item.IsLane && (item == one || random.Next(3) == 0)).Select(item => item.Id!).ToList();
        var variable = editor.Graph.Items.SelectMany(item => item.Settings.Where(node => node.Name == "var").Select(node => (item.Id, Name: node.Arguments.First().Value.Text))).OrderBy(_ => random.Next()).FirstOrDefault();
        switch (kind)
        {
            case "move": return editor.Move(id, spot);
            case "wrap": return editor.Wrap(beside, random.Next(4) == 0 ? new NewItem("if", null, [("", NewValue.Text("1 > 0"))], []) : new NewItem("sequence", random.Next(3) == 0 ? Names[random.Next(Names.Length)] : "w", [], []));
            case "unwrap": if (!one.IsContainer) return null; asked.Id = id; return editor.Unwrap(id);
            case "delete": asked.Id = id; return editor.Delete(id);
            case "rename": return editor.Rename(id, random.Next(2) == 0 ? "z" : Names[random.Next(Names.Length)]);
            case "rename variable": if (variable.Id == null) return null; asked.Renamed = (variable.Id, variable.Name, "least"); return editor.RenameDeclaration(new GraphAddress(variable.Id, "var", variable.Name), "least");
            case "remove variable": return variable.Id == null ? null : editor.SetSetting(new GraphAddress(variable.Id, "var", variable.Name), null);
            case "add": return editor.Add(spot, new NewItem("step", random.Next(3) == 0 ? "y" : Names[random.Next(Names.Length)], [], []));
            case "paste": asked.Copied = page.Ids.Where(inner => beside.Any(outer => page.Inside(inner, outer))).ToList(); return editor.Paste(spot, editor.Copy(beside));
            case "connect":
            {
                if (one.Parent!.Items.Where(item => !item.IsLane && item != one).OrderBy(_ => random.Next()).FirstOrDefault() is not { } other) return null;
                (asked.Id, asked.To) = (id, other.Id);
                return editor.Connect(id, other.Id!);
            }
            default:
            {
                var wire = editor.Graph.Uses.Where(use => use.IsWire && use.Target is { } from && (from.Item != null || from.Scope.IsRoot)).OrderBy(_ => random.Next()).FirstOrDefault();
                if (wire == null) return null;
                (asked.Id, asked.To) = (wire.Target!.Item?.Id ?? "g1", wire.Owner.Id);
                return editor.Disconnect(asked.Id!, asked.To!);
            }
        }
    }

    /// <summary>Writes a graph with one statement on each line, which the page below can read without a reader for KDL.</summary>
    sealed class Maker(Random random, bool hides, bool twins)
    {
        int ids, values, notes;

        public string Graph() => "graph g id=g1 {\n" + Block(0, "  ", []) + "}\n";

        string Note(string space) => random.Next(4) == 0 ? $"{space}// note{++notes}\n" : "";

        string Block(int depth, string space, IReadOnlyList<string> around, string? only = null)
        {
            var text = "";
            var free = Variables.Concat(Names).Except(hides && random.Next(2) == 0 ? [] : around).ToList();
            var here = new List<string>();
            foreach (var name in free.Intersect(Variables).Where(_ => random.Next(3) == 0)) { here.Add(name); text += $"{space}var {name} value=1\n"; }
            var steps = free.Intersect(Names).OrderBy(_ => random.Next()).Take(random.Next(1, 4)).ToList();
            // The second one of a name. A wire cannot lead to it.
            if (twins && steps.Count > 1 && random.Next(2) == 0) steps[random.Next(1, steps.Count)] = steps[0];
            here.AddRange(steps);
            List<string> known = [.. around, .. here], before = [];
            foreach (var name in steps)
            {
                var word = only == "flow" ? random.Next(3) == 0 ? "stage" : "step" : depth < 3 ? random.Next(8) switch { 0 or 1 => "for-each", 2 or 3 => "sequence", 4 => "dataflow", 5 => "if", _ => "step" } : "step";
                text += $"{Note(space)}{space}{word}{word switch { "if" => $" \"{Code(known)}\"", "for-each" => $" {name} in=\"{Code(known)}\"", _ => " " + name }} id=i{++ids} {{\n";
                var inner = space + "  ";
                if (only != "flow")
                    foreach (var from in before.Distinct().Where(_ => random.Next(2) == 0)) text += $"{Note(inner)}{inner}after {from} on={(random.Next(4) switch { 0 => "failure", 1 => "any", _ => "success" })}\n";
                if (only != "flow" && random.Next(12) == 0) text += $"{Note(inner)}{inner}after {Names.Except(here).FirstOrDefault() ?? "nobody"} on=success\n";
                if (only == "flow") for (var i = random.Next(0, 4); i > 0; i--) text += $"{Note(inner)}{inner}in rows from={Path(known)}\n";
                if (word is "step" or "stage") for (var i = random.Next(0, 4); i > 0; i--) text += Setting(inner, known);
                else text += (random.Next(3) == 0 ? Setting(inner, known) : "") + Block(depth + 1, inner, known, word == "dataflow" ? "flow" : null);
                if (word is "sequence" or "for-each")
                    foreach (var lane in new[] { "catch", "finally" })
                        if (random.Next(5) == 0) text += $"{Note(inner)}{inner}{lane} {{\n{Block(3, inner + "  ", known)}{inner}}}\n";
                text += $"{space}}}{(word is "step" or "stage" ? "" : " // " + (word == "if" ? word : name))}\n";
                if (word != "if") before.Add(name);
            }
            return text;
        }

        string Setting(string space, IReadOnlyList<string> known)
        {
            var tag = $"v{++values}";
            return Note(space) + random.Next(9) switch
            {
                8 => $"{space}map {tag} from={Path(known)}\n",
                0 => $"{space}restart-if-changed {Path(known)} {Path(known)} tag={tag}\n",
                1 => $"{space}undoes {Path(known)} tag={tag}\n",
                2 => $"{space}attach {tag} {{\n{space}  rows {known[random.Next(known.Count)]}\n{space}  column c{tag} from={Path(known)}\n{space}  column d{tag} from={Path(known)}\n{space}}}\n",
                3 => $"{space}attach {tag} {{\n{space}  column c{tag} from={Path(known)}\n{space}}}\n",
                4 => $"{space}bind {tag} value=\"{Code(known)}\"\n",
                _ => $"{space}bind {tag} from={Path(known)}\n"
            };
        }

        // Any path will do. It may name a step, a variable, a field of an item, or nothing.
        string Path(IReadOnlyList<string> known) => string.Join('.', Enumerable.Range(0, random.Next(1, 4)).Select(i => i == 0 && random.Next(10) > 0 ? known[random.Next(known.Count)] : Names[random.Next(Names.Length)]));
        string Code(IReadOnlyList<string> known) => Path(known) + (random.Next(2) == 0 ? "" : " + " + Path(known));
    }

    readonly record struct Key(string Id, string Tag, int Number);

    sealed record Value(Key Key, Block Block, Block Setting, string Path, bool IsCode, bool IsRows, string How, int Line)
    {
        // In a map, a name may be a column of the rows.
        public bool IsMap => Setting.Word == "map";
        public override string ToString() => $"{Key.Tag} of {Key.Id} on line {Line}, {Path},";
    }

    sealed class Block
    {
        public required string[] Words { get; init; }
        public required int Line { get; init; }
        public required Block? Parent { get; init; }
        public List<Block> Inside { get; } = [];
        public int Last { get; set; }
        public string Word => Words[0];
        public string? Property(string key) => Words.FirstOrDefault(word => word.StartsWith(key + "=", StringComparison.Ordinal))?[(key.Length + 1)..].Trim('"');
        public string? Id => Property("id");
        public bool IsLane => Word is "catch" or "finally";
        public bool IsItem => Id != null;
        public string? Name => Word is "if" or "catch" or "finally" ? null : Words[1].Trim('"');
        public string Label => Id ?? Parent!.Label + "/" + Word;
        public Block Item => IsItem || IsLane ? this : Parent!.Item;
        public bool Holds => IsLane || IsItem && Word is not ("step" or "stage");
        public IEnumerable<Block> All => Inside.SelectMany(inner => inner.All).Prepend(this);
        public bool Contains(Block other) { for (var at = other; at != null; at = at.Parent) if (at == this) return true; return false; }
    }

    /// <summary>The text, line by line. It knows names only by the rules of the design, written down here a second time.</summary>
    sealed class Page
    {
        readonly Block root;
        readonly Dictionary<string, Block> items;
        public string Text { get; }
        public List<Value> Values { get; } = [];
        public List<Value> Wires { get; } = [];
        public List<(string Text, int Line)> Comments { get; } = [];
        public HashSet<string> Ids { get; }

        public Page(string text)
        {
            Text = text;
            Block? top = null, now = null;
            var lines = text.Split('\n');
            for (var i = 0; i < lines.Length; i++)
            {
                var line = lines[i].Trim();
                if (line.StartsWith("//", StringComparison.Ordinal)) { Comments.Add((line, i + 1)); continue; }
                if (line.Length == 0) continue;
                if (line[0] == '}') { now!.Last = i + 1; now = now.Parent; continue; }
                // A space between quotes is part of the word.
                var words = line.TrimEnd('{', ' ').Split('"').SelectMany((part, n) => n % 2 == 1 ? [part.Replace(' ', '\t')] : new[] { part }).Aggregate((left, right) => left + "\"" + right).Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(word => word.Replace('\t', ' ')).ToArray();
                var block = new Block { Words = words, Line = i + 1, Parent = now, Last = i + 1 };
                now?.Inside.Add(block);
                top ??= block;
                if (line.EndsWith('{')) now = block;
            }
            root = top!;
            items = root.All.Where(block => block.IsItem).ToDictionary(block => block.Id!);
            Ids = [.. items.Values.Where(block => block != root).Select(block => block.Id!)];
            foreach (var block in root.All) Read(block);
        }

        void Read(Block block)
        {
            var item = block.Item;
            var setting = block;
            while (setting != item && setting.Parent != item) setting = setting.Parent!;
            // Without an id of its own, a lane counts as its container.
            void Add(string tag, string path, bool code = false) => Values.Add(new(new(item.Id ?? item.Parent!.Id!, tag, Values.Count(value => value.Key.Tag == tag && value.Key.Id == (item.Id ?? item.Parent!.Id!))), item, setting, path, code, false, "", block.Line));
            void AddCode(string tag, string code) { foreach (var path in code.Split(" + ")) Add(tag, path, true); }
            if (block.Word == "after") Wires.Add(new(new(item.Id!, "after", 0), item, setting, block.Words[1], false, false, block.Words[2], block.Line));
            else if (block.Word == "in") Wires.Add(new(new(item.Id!, "in", 0), item, setting, block.Property("from")!, false, true, "rows", block.Line));
            else if (block.Word is "restart-if-changed" or "undoes") foreach (var name in block.Words[1..^1]) Add(block.Property("tag")!, name);
            else if (block.Word == "if" && block.IsItem) AddCode("if", block.Words[1].Trim('"'));
            else if (block.Word == "for-each") AddCode("in", block.Property("in")!);
            else if (block.Property("from") is { } from) Add(block.Words[1], from);
            else if (block.Word == "bind") AddCode(block.Words[1], block.Property("value")!);
        }

        public string Wire(Value wire) => $"{wire.Key.Id} {wire.How} {(Meaning(wire) is { Length: > 0 } meaning ? meaning : "? " + wire.Path)}";

        /// <summary>The id of what is named, how, and what is left of the path. Empty if it is nothing.</summary>
        public string Meaning(Value value)
        {
            var path = value.Path.Split('.');
            var isWire = value.Setting.Word is "after" or "in";
            // Names that the statement brings itself come first.
            if (!isWire && value.Setting != value.Block && !value.IsCode && value.Setting.All.Any(block => block.Word == "rows" && block.Words[1] == path[0]) && value.Setting.Word == "attach") return $"{value.Block.Label}|rows|{value.Path}";
            var start = value.Block.Holds && !isWire && value.Setting != value.Block ? value.Block : value.Block.Parent!;
            // Only a value with from= and C# have a current item. The other words want a step.
            var hasItem = !isWire && (value.IsCode || value.Setting.Word is "bind" or "attach" or "map");
            for (var scope = start; scope != null; scope = scope.Parent)
            {
                if (scope.Inside.Exists(block => block.Word == "var" && block.Words[1] == path[0])) return $"{scope.Label}|var {path[0]}|{Rest(1)}";
                if (scope.Inside.Find(block => block.IsItem && block.Name == path[0]) is not { } item) continue;
                for (var at = 1; ; at++)
                {
                    if (hasItem && item.Word == "for-each" && item.Contains(start)) return $"{item.Id}|item|{Rest(at)}";
                    if (at == path.Length || !item.Holds || item.Inside.Find(block => block.IsItem && block.Name == path[at]) is not { } next) return value.IsMap && at == path.Length ? "" : $"{item.Id}||{Rest(at)}";
                    item = next;
                }
            }
            return "";

            string Rest(int from) => string.Join('.', path[from..]);
        }

        /// <summary>Every path that could mean this, by the names of the containers around it.</summary>
        public IEnumerable<string> PathsTo(string meaning)
        {
            if (meaning == "" || !items.TryGetValue(meaning.Split('|')[0], out var item) || meaning.Split('|')[1] is not ("" or "item")) yield break;
            var rest = meaning.Split('|')[2];
            var path = "";
            for (var at = item; at is { Name: not null, Parent: not null }; at = at.Parent)
            {
                path = path == "" ? at.Name : at.Name + "." + path;
                yield return rest == "" ? path : path + "." + rest;
            }
        }

        public bool Inside(string id, string outer) => items[outer].Contains(items[id]);
        public bool IsPartOf(int comment, string id)
        {
            var first = items[id].Line;
            while (Comments.Exists(comment => comment.Line == first - 1)) first--;
            return comment >= first && comment <= items[id].Last;
        }
        /// <summary>The steps that stand directly in a container.</summary>
        public IEnumerable<string> InsideOf(string id) => items[id].Inside.Where(block => block.IsItem).Select(block => block.Id!);
        public bool IsDirectlyInLane(string id) => items[id].Parent!.IsLane;
        public bool IsInLane(string id) { for (var at = items[id]; at != null; at = at.Parent) if (at.IsLane) return true; return false; }
        public int LineOf(string id) => items[id].Line;
        public bool AreNeighbours(string one, string other) => items.TryGetValue(one, out var first) && first.Parent == items[other].Parent;

        /// <summary>The two neighbours that hold these steps, or nothing if one of them holds the other.</summary>
        public (string From, string To)? Edge(string from, string to)
        {
            for (var end = items[to]; end != null; end = end.Parent)
                for (var start = items[from]; start != null; start = start.Parent)
                    if (start.Parent == end.Parent) return start == end || start.IsLane || end.IsLane ? null : (start.Id!, end.Id!);
            return null;
        }
    }
}
