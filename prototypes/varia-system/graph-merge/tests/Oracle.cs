namespace Varia.Proofs.GraphMerge.Tests;

/// <summary>
/// What a small graph means, read line by line from the text. It shares no code with the merge or with the reader of S0-05: names, wires
/// and notes are worked out here a second time, by the rules of the design. A setting is known by its tag, such as v7, which no edit
/// changes, so the oracle never has to guess which line of one file is which line of another one.
/// </summary>
sealed class Page
{
    public sealed class Block
    {
        public required string[] Words { get; init; }
        public required string Line { get; init; }
        public required int Number { get; init; }
        public required Block? Parent { get; init; }
        public required string Note { get; init; }
        public string Behind { get; init; } = "";
        public string Closing { get; set; } = "";
        public string ClosingLine { get; set; } = "";
        public List<Block> Inside { get; } = [];
        public string Word => Words[0];
        public string? Property(string key) => Words.FirstOrDefault(word => word.StartsWith(key + "=", StringComparison.Ordinal))?[(key.Length + 1)..].Trim('"');
        public string? Id => Property("id");
        public bool IsLane => Word is "catch" or "finally" or "case";
        public bool IsItem => Id != null;
        public bool Holds => IsLane || IsItem && Word is not ("step" or "stage");
        public string? Name => IsLane || Word is "if" or "while" or "switch" ? null : Words[1];
        /// <summary>The id, and for a lane that of its container with the words of the lane.</summary>
        public string Label => Id ?? Parent!.Label + "/" + string.Join(' ', Words);
        public Block Owner => IsItem || IsLane ? this : Parent!.Owner;
        public IEnumerable<Block> All => Inside.SelectMany(inner => inner.All).Prepend(this);
        public IEnumerable<Block> Up { get { for (var at = this; at != null; at = at.Parent) yield return at; } }
        public bool Contains(Block other) { for (var at = other; at != null; at = at.Parent) if (at == this) return true; return false; }
    }

    /// <summary>One name. Kind is code, map or from. Said is the path as it is written, with the names of C# in its own spelling.</summary>
    public sealed record Use(string Tag, Block Block, string Path, string Kind, string Means);

    public string Text { get; }
    public Block Root { get; }
    public Dictionary<string, Block> Items { get; }
    /// <summary>By tag, all names of that line together with what they mean.</summary>
    public Dictionary<string, List<Use>> Values { get; } = [];
    public Dictionary<string, Block> Tagged { get; } = [];
    public List<(Block Block, string From, string To, string How)> Wires { get; } = [];
    public List<string> Loose { get; } = [];

    public Page(string text)
    {
        Text = text;
        Block? root = null, now = null;
        List<string> above = [];
        var lines = text.Split('\n');
        for (var i = 0; i < lines.Length; i++)
        {
            var line = lines[i].Trim();
            if (line.StartsWith("//", StringComparison.Ordinal)) { above.Add(line); continue; }
            if (line.Length == 0 || line[0] == '}')
            {
                Loose.AddRange(above.Select(comment => $"{now?.Label} {comment}"));
                above = [];
                if (line.Length > 0) { (now!.Closing, now.ClosingLine) = (line[1..].Trim(), lines[i]); now = now.Parent; }
                continue;
            }
            var behind = line.IndexOf(" //", StringComparison.Ordinal) is var at && at >= 0 ? line[(at + 1)..] : "";
            var said = at >= 0 ? line[..at].Trim() : line;
            // A space between quotes is a part of the word.
            var words = said.TrimEnd('{', ' ').Split('"').SelectMany((part, n) => n % 2 == 1 ? [part.Replace(' ', '\t')] : new[] { part }).Aggregate((left, right) => left + "\"" + right).Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(word => word.Replace('\t', ' ')).ToArray();
            var block = new Block { Words = words, Line = said.TrimEnd('{', ' '), Number = i, Parent = now, Note = string.Join('\n', above), Behind = behind };
            above = [];
            now?.Inside.Add(block);
            root ??= block;
            if (said.EndsWith('{')) now = block;
        }
        Root = root!;
        Items = Root.All.Where(block => block.IsItem).ToDictionary(block => block.Id!);
        foreach (var block in Root.All) Read(block);
    }

    void Read(Block block)
    {
        if (block.Word == "after" && !block.IsItem) { Wires.Add((block, Means(block, block.Words[1], "wire"), block.Owner.Label, string.Join(' ', block.Words[2..]))); return; }
        if (block.Word == "in" && !block.IsItem) { Wires.Add((block, Means(block, block.Property("from")!, "wire"), block.Owner.Label, "rows")); return; }
        var tag = block.IsItem || block.IsLane ? block.Label : block.Words.FirstOrDefault(word => word.Length > 1 && word[0] == 'v' && word[1..].All(char.IsAsciiDigit)) ?? block.Property("tag") ?? $"{block.Owner.Label} {block.Word} {(block.Words.Length > 1 ? block.Words[1] : "")}";
        if (block != Root) Tagged[tag] = block;
        var uses = new List<Use>();
        if (block.Word is "undoes" or "restart-if-changed") foreach (var path in block.Words[1..^1]) Add(path, "naming");
        else if (block.Word == "into") Add(block.Words[1], "into");
        else if (block.Word is "if" or "while" or "switch") Code(block.Words[1].Trim('"'));
        else if (block.Word == "for-each") Code(block.Property("in")!);
        else if (block.Word == "map") Add(block.Property("from")!, "map");
        else if (block.Property("from") is { } from) Add(from, "from");
        else if (block.Property("value") is { } code) Code(code);
        if (uses.Count > 0) Values[tag] = uses;

        void Code(string code) { foreach (var path in code.Split(" + ")) Add(path, "code"); }
        void Add(string path, string kind) => uses.Add(new(tag, block, path, kind, Means(block, path, kind)));
    }

    static string InCode(string name) => string.Concat(name.Split('-').Select((part, i) => i == 0 || part.Length == 0 ? part : char.ToUpperInvariant(part[0]) + part[1..]));

    /// <summary>What a path means from a line: an id, a variable of a container, or the item of a loop, and the rest of the path. Empty if it is nothing.</summary>
    public string Means(Block block, string path, string kind)
    {
        var parts = path.Split('.');
        var isCode = kind == "code";
        bool Is(string? name, string part) => name != null && (isCode ? InCode(name) == part : name == part);
        // A wire and the line of a step itself stand beside the step. Its other lines also see what is inside.
        var start = kind == "wire" || block.IsItem ? block.Owner.Parent! : block.Owner.Holds ? block.Owner : block.Owner.Parent!;
        for (var scope = start; scope != null; scope = scope.Parent)
        {
            if (scope.Inside.Find(one => one.Word == "var" && Is(one.Words[1], parts[0])) is { } variable) return $"{scope.Label} var {variable.Words[1]} {string.Join('.', parts[1..])}";
            if (scope.Inside.Find(one => one.IsItem && Is(one.Name, parts[0])) is not { } item) continue;
            for (var at = 1; ; at++)
            {
                if (kind is "code" or "from" or "map" && item.Word == "for-each" && item.Contains(start)) return $"{item.Id} item {string.Join('.', parts[at..])}";
                if (at == parts.Length || !item.Holds || item.Inside.Find(one => one.IsItem && Is(one.Name, parts[at])) is not { } next)
                    // A step without a field behind it is no value, so in a map it is a column.
                    return kind == "map" && at == parts.Length ? "" : $"{item.Id} step {string.Join('.', parts[at..])}{(at < parts.Length && item.Inside.Exists(one => one.Word == "output" && Is(one.Words[1], parts[at])) ? " by an output" : "")}";
                item = next;
            }
        }
        return "";
    }

    /// <summary>Whether what stands in this block runs only after the step that it names: 2 after its success, 1 after its end, 0 if not.</summary>
    public int Waits(Block block, string id) => Waits(block, id, true) ? 2 : Waits(block, id, false) ? 1 : 0;

    bool Waits(Block block, string id, bool onlySuccess)
    {
        Block target = Items[id], owner = block.Owner;
        return target.Contains(owner) || owner.Contains(target) || Behind(target, onlySuccess).Contains(owner);
    }

    readonly Dictionary<(Block, bool), HashSet<Block>> behind = [];
    List<(Block From, Block To, string How)>? links;

    /// <summary>
    /// What makes one thing wait for another one: a wire between two neighbours, or a Stage that a Data Flow reads. That one waits for the
    /// Data Flow with the Stage, or for the outermost container around it that the reader is not in.
    /// </summary>
    List<(Block From, Block To, string How)> Links
    {
        get
        {
            if (links != null) return links;
            links = [];
            foreach (var wire in Wires)
            {
                if (wire.From.Split(' ') is not [var id, "step", ..]) continue;
                Block from = Items[id], to = wire.Block.Owner;
                if (from.Parent == to.Parent) links.Add((from, to, wire.How));
                else if (wire.How == "rows" && from.Word == "stage" && StageOf(wire.Block) is var (outer, _, reader)) links.Add((outer, reader, "stage"));
            }
            return links;
        }
    }

    (Block Outer, Block Flow, Block Reader)? StageOf(Block wire)
    {
        Block stage = Items[Means(wire, wire.Property("from")!, "wire").Split(' ')[0]], flow = stage.Parent!.Word == "dataflow" ? stage.Parent : stage, reader = wire.Owner.Parent!.Word == "dataflow" ? wire.Owner.Parent : wire.Owner;
        if (flow.Contains(reader) || reader.Contains(flow)) return null;
        var outer = flow.Up.Last(at => !at.Contains(reader));
        return outer.IsLane ? null : (outer, flow, reader);
    }

    /// <summary>Everything that begins only after this has ended. It goes forward from there, until nothing more is found.</summary>
    HashSet<Block> Behind(Block target, bool onlySuccess)
    {
        if (behind.TryGetValue((target, onlySuccess), out var known)) return known;
        HashSet<Block> begins = [], ends = [.. target.Up];
        for (var count = -1; count < begins.Count;)
        {
            count = begins.Count;
            foreach (var (from, to, how) in Links) if (ends.Contains(from) && (!onlySuccess || how is "stage" or "rows" or "on=success")) Add(to);
            // A lane runs after the steps beside it, also after a failure. A finally comes after the catch.
            if (!onlySuccess) foreach (var lane in Root.All.Where(block => block.Word is "catch" or "finally" && !begins.Contains(block) && block.Parent!.Inside.Any(one => one != block && (one.IsItem || one.IsLane) && ends.Contains(one) && (block.Word == "finally" || one.Word != "finally"))).ToList()) Add(lane);
        }
        return behind[(target, onlySuccess)] = begins;

        void Add(Block block)
        {
            begins.UnionWith(block.All);
            ends.UnionWith(block.All);
            // What holds it ends only after it.
            ends.UnionWith(block.Up);
        }
    }

    /// <summary>
    /// Whether a step runs, if this one fails when it runs, or if nothing fails. It asks backwards: is all around the step begun, and what
    /// became of the steps that it waits for?
    /// </summary>
    public bool Runs(string id, string? fails) => Runs(Items[id], fails, Root, []);

    bool Runs(Block block, string? fails, Block within, HashSet<Block> open) => block.Up.TakeWhile(at => at != within).All(at => at.IsLane ? at.Word != "catch" || IsBroken(at.Parent!, fails, open) : End(at, fails, open) is "good" or "failed");

    /// <summary>
    /// What becomes of a step if all around it begins: "good", "failed", "blocked" by something that did not succeed, "not chosen" because
    /// the failure that it is for did not come, or "never" behind a circle, where nothing begins.
    /// </summary>
    string End(Block block, string? fails, HashSet<Block> open)
    {
        if (ends.TryGetValue((block, fails), out var known)) return known;
        var end = Find(block, fails, open);
        // In a circle, it depends on where one began to look.
        if (end != "never") ends[(block, fails)] = end;
        return end;
    }

    readonly Dictionary<(Block, string?), string> ends = [];

    string Find(Block block, string? fails, HashSet<Block> open)
    {
        if (!open.Add(block)) return "never";
        try { return Find(); } finally { open.Remove(block); }

        string Find()
        {
            var seen = Links.Where(link => link.To == block).Select(link => (link.How, End: End(link.From, fails, open))).ToList();
            if (seen.Exists(wire => wire.End == "never")) return "never";
            // A Stage that was not filled counts as not chosen, also if a catch took the error and all is well around it.
            foreach (var wire in Wires.Where(wire => wire.How == "rows" && wire.From.Split(' ') is [var id, "step", ..] && Items[id].Word == "stage" && Items[id].Parent != wire.Block.Owner.Parent))
                if (StageOf(wire.Block) is var (outer, flow, reader) && reader == block && (End(outer, fails, open) == "not chosen" || End(outer, fails, open) == "good" && !(Runs(flow, fails, outer, open) && End(flow, fails, open) == "good"))) return "not chosen";
            var chosen = seen.Where(wire => wire.End != "not chosen").ToList();
            if (seen.Count > 0 && chosen.Count == 0) return "not chosen";
            var failures = chosen.Where(wire => wire.How.StartsWith("on=failure", StringComparison.Ordinal)).ToList();
            if (failures.Count > 0 && failures.TrueForAll(wire => wire.End != "failed")) return "not chosen";
            if (chosen.Except(failures).Any(wire => wire.End == "blocked" || wire.End == "failed" && !wire.How.StartsWith("on=any", StringComparison.Ordinal))) return "blocked";
            bool InLane(string word) => block.Inside.Any(lane => lane.Word == word && lane.Inside.Any(one => one.IsItem && End(one, fails, open) == "failed"));
            return InLane("finally") || IsBroken(block, fails, open) && (!block.Inside.Exists(one => one.Word == "catch") || InLane("catch")) ? "failed" : "good";
        }
    }

    /// <summary>Whether the whole graph fails if this one does.</summary>
    public bool IsFailed(string fails) => End(Root, fails, []) == "failed";

    /// <summary>It is the one that fails, or something in it failed. What fails in a lane comes later.</summary>
    bool IsBroken(Block block, string? fails, HashSet<Block> open) => fails != null && block.Id == fails || block.Inside.SelectMany(one => one.Word == "case" ? one.Inside : [one]).Any(one => one.IsItem && End(one, fails, open) == "failed");

    /// <summary>
    /// Whether a step that runs if this one fails does so for certain. In a container that does not keep going, a step begins after a failure
    /// only behind it. Null if that cannot be said, because one of them holds the other or the first one does not run. A loop around it goes
    /// on with its other items if it keeps going, or if nothing that stands directly in it failed.
    /// </summary>
    public bool? IsCertain(string id, string fails)
    {
        Block step = Items[id], from = Items[fails];
        if (from.Contains(step) || !Runs(fails, fails)) return null;
        bool Failed(Block block) => End(block, fails, []) == "failed";
        static bool KeepsGoing(Block box) => (box.IsLane ? box.Parent! : box).Inside.Exists(one => one.Word == "keep-going" && !one.Words.Contains("#false"));
        if (step.Contains(from)) return Repeats(step) && step.Word != "while" ? KeepsGoing(step) || !step.Inside.Any(one => one.IsItem && Failed(one)) : null;
        var box = from.Up.First(at => at.Contains(step));
        // A Data Flow fails as one, so nobody relies on what else in it still runs then.
        if (box.Word == "dataflow") return null;
        Block one = from.Up.Last(at => at != box && box.Contains(at)), other = step.Up.Last(at => at != box && box.Contains(at));
        return one.IsLane || other.IsLane || KeepsGoing(box) || !Failed(one) || !Links.Exists(link => link.To == other) || Behind(one, false).Contains(step) || Behind(other, false).Contains(from);
    }

    /// <summary>All values that a line reads, also the rows of a wire.</summary>
    public List<Use> Reads => reads ??= [.. Values.Values.SelectMany(uses => uses).Where(use => use.Kind != "into").Concat(Wires.Where(wire => wire.How == "rows").Select(wire => new Use(wire.To + " rows", wire.Block, wire.Block.Property("from")!, "rows", wire.From)))];
    List<Use>? reads;

    /// <summary>
    /// What two steps have in common because one container holds both: where, what it is, and if another container around both would do as
    /// well. For a step and itself, that is everything that a container does with it.
    /// </summary>
    public List<(string Where, string What, bool IsAny)> Shares(string one, string two)
    {
        List<(string, string, bool)> all = [];
        foreach (var box in Items[one].Up.Where(at => at.IsItem && at.Id != one && at != Root && at.Contains(Items[two])))
        {
            // In two lanes of a switch, only one of them runs.
            string? Lane(string id) => Items[id].Up.TakeWhile(at => at != box).LastOrDefault(at => at.IsLane && at.Parent == box)?.Label;
            if (box.Word is "if" or "switch" && Lane(one) == Lane(two)) all.Add((Lane(one) ?? box.Id!, "condition", false));
            if (Repeats(box)) all.Add((box.Id!, "turn", false));
            foreach (var word in new[] { "retry", "time-limit", "catch" }) if (box.Inside.Exists(line => line.Word == word)) all.Add((box.Id!, word, false));
            if (box.Inside.Exists(line => line.Word == "one-transaction")) all.Add((box.Id!, "transaction", true));
            if (KeepsConnection(box)) all.Add((box.Id!, "connection", true));
        }
        return all;
    }

    static bool KeepsConnection(Block box) => box.Inside.Exists(line => line.Word is "one-transaction" or "keep-one-connection");

    /// <summary>By step and word, every step that it undoes or restarts for. A retry repeats a transaction or a kept connection as a whole.</summary>
    public HashSet<string> Named => named ??= [.. Values.Values.SelectMany(uses => uses).Where(use => use.Kind == "naming" && use.Means.Split(' ') is [_, "step", ..]).SelectMany(use =>
    {
        var target = Items[use.Means.Split(' ')[0]];
        if (use.Block.Word == "undoes") target = target.Up.LastOrDefault(at => at.IsItem && at != Root && KeepsConnection(at)) ?? target;
        return target.All.Where(one => one.IsItem && !one.Holds && !use.Block.Owner.Contains(one)).Select(one => $"{use.Block.Owner.Id} {use.Block.Word} {one.Id}");
    })];
    HashSet<string>? named;

    static bool Repeats(Block block) => block.Word is "for-each" or "while";

    /// <summary>
    /// Where a value comes from. For a step, the loops that it leaves on its way to the reader. For a variable, every step whose value the reader can find in it, with how sure that is.
    /// </summary>
    public string ComesFrom(Use use)
    {
        if (use.Means.Split(' ') is not [var place, var kind, ..] || kind == "item") return "";
        var reader = use.Block.Owner;
        if (kind == "step") return string.Join(' ', Items[place].Up.Where(at => Repeats(at) && !at.Contains(reader)).Select(at => at.Label));
        var found = Fillers(use, _ => true, 2);
        return string.Join("; ", found.Select(one => $"{one.Writer.Id} {one.When} in {string.Join(' ', one.Only.Select(at => at.Label))} turns {(one.When > 0 ? "" : string.Join(' ', one.Shared.Select(at => at.Label)))} before {string.Join(' ', found.Where(other => IsEarlier(one.Writer, other.Writer)).Select(other => other.Writer.Id))}"));
    }

    /// <summary>
    /// What the reader finds if this step fails, or if nothing fails: "there" or "nothing" for the result of a step, and the steps
    /// that filled it last for a variable. "unread" if the reader does not run then.
    /// </summary>
    public string Finds(Use use, string? fails)
    {
        if (use.Means.Split(' ') is not [var place, var kind, ..] || kind == "item") return "there";
        var reader = use.Block.Owner;
        bool Succeeds(Block block) => Runs(block, fails, Root, []) && End(block, fails, []) == "good";
        if (!Runs(reader, fails, Root, []) || HandsOut(use.Block) && End(reader, fails, []) != "good") return "unread";
        if (kind != "step") return "filled by " + string.Join(' ', Fillers(use, Succeeds, 1).Select(one => one.Writer.Id));
        var step = Items[place];
        return step.Contains(reader) || reader.Contains(step) && !HandsOut(use.Block) || Succeeds(step) ? "there" : "nothing";
    }

    /// <summary>A line with which a graph or a container gives something to others, when all in it is done.</summary>
    static bool HandsOut(Block line) => line.Up.TakeWhile(at => at != line.Owner).LastOrDefault() is { Word: "output" or "result" } && line.Owner.Holds;

    readonly Dictionary<string, HashSet<string>> origins = [];

    /// <summary>
    /// Every step from which something comes to this line, and what is taken of it: from the line itself, from who fills a variable that it
    /// reads, and from what those steps read.
    /// </summary>
    public HashSet<string> Origins(string tag)
    {
        if (origins.TryGetValue(tag, out var known)) return known;
        HashSet<string> found = [], seen = [];
        Follow(Reads.Where(use => use.Tag == tag));
        return origins[tag] = found;

        void Follow(IEnumerable<Use> uses)
        {
            foreach (var use in uses.Where(use => use.Kind != "naming" && use.Means.Split(' ') is [_, "step" or "var", ..]))
            {
                found.Add(use.Means);
                foreach (var step in use.Means.Split(' ')[1] == "step" ? [Items[use.Means.Split(' ')[0]]] : Fillers(use, _ => true, 2).Select(one => one.Writer))
                    if (seen.Add(step.Id!)) { found.Add(step.Id!); Follow(Reads.Where(one => one.Block.Owner == step)); }
            }
        }
    }

    bool IsEarlier(Block one, Block other) => one != other && !one.Contains(other) && Waits(other, one.Id!) > 0;

    /// <summary>
    /// The steps that put something into the variable which the reader can still find there. Another step hides them if it comes later and
    /// the reader waits for it at least like sure: 2 for its success, 1 for its end.
    /// </summary>
    List<(Block Writer, int When, List<Block> Only, List<Block> Shared)> Fillers(Use use, Func<Block, bool> counts, int sure)
    {
        var (place, reader) = (use.Means.Split(' ')[0], use.Block.Owner);
        var variable = $"{place} var {use.Means.Split(' ')[2]} ";
        var writers = Values.Values.SelectMany(uses => uses).Where(one => one.Kind == "into" && one.Means == variable).Select(one => one.Block.Owner).Distinct().Where(counts).ToList();
        // Loops around both in which the variable lives on. There, the reader also finds what a later step left in the turn before.
        List<Block> Shared(Block writer) => writer.Up.Where(at => at != writer && at != reader && Repeats(at) && at.Contains(reader) && at.Label != place && at.Up.Any(outer => outer.Label == place)).ToList();
        List<Block> Only(Block writer) => writer.Parent!.Up.Where(at => !at.Contains(reader) && at.Word is not ("sequence" or "dataflow")).ToList();
        // 2 and 1 as in Waits, 0 for beside it, -1 for later than it.
        int When(Block writer)
        {
            if (writer.Contains(reader)) return -1;
            if (reader.Contains(writer)) return HandsOut(use.Block) ? 2 : reader.Word == "while" ? 0 : -1;
            return Waits(use.Block, writer.Id!) is > 0 and var wait ? wait : reader.Id != null && Waits(writer, reader.Id) > 0 ? -1 : 0;
        }
        bool IsHidden(Block writer) => writers.Exists(other => other != writer && When(other) >= sure && Only(other).Count == 0 && (When(writer) < 0 ? Shared(writer).TrueForAll(loop => loop.Contains(other)) : IsEarlier(writer, other)));
        return writers.Where(writer => (When(writer) >= 0 || Shared(writer).Count > 0) && !IsHidden(writer)).OrderBy(writer => writer.Id, StringComparer.Ordinal).Select(writer => (writer, When(writer), Only(writer), Shared(writer))).ToList();
    }

    /// <summary>Two names in one container that are the same in C#.</summary>
    public HashSet<string> Twins => Root.All.Where(block => block.Holds).SelectMany(scope => scope.Inside.Where(one => one.IsItem && one.Name != null || one.Word == "var").Select(one => one.Words[1]).Distinct().GroupBy(InCode).Where(group => group.Count() > 1).Select(group => scope.Label + " " + string.Join(' ', group.Order(StringComparer.Ordinal)))).ToHashSet();

    /// <summary>Neighbours with exactly the same name, and how many.</summary>
    public Dictionary<string, int> SameNames => Root.All.Where(block => block.Holds).SelectMany(scope => scope.Inside.Where(one => one.IsItem && one.Name != null || one.Word == "var").GroupBy(one => one.Words[1]).Where(group => group.Count() > 1).Select(group => (Name: $"{scope.Label} {group.Key}", Count: group.Count()))).ToDictionary(same => same.Name, same => same.Count);

    /// <summary>Order wires that do not join two neighbours, by what they join. One that names nothing is not among them.</summary>
    public HashSet<string> Strangers => Wires.Where(wire => wire.How != "rows" && wire.From.Length > 0 && (wire.From.Split(' ') is not [var id, "step", ..] || Items[id].Parent != wire.Block.Owner.Parent)).Select(wire => $"{wire.From} {wire.To}").ToHashSet();

    /// <summary>What waits for its own end, so that it can never begin.</summary>
    public IEnumerable<string> InCircle => Items.Values.Where(item => item != Root && IsBehindItself(item) && !IsBehindItself(item.Parent!)).Select(item => item.Id!);
    public bool HasCircle => InCircle.Any();
    bool IsBehindItself(Block block) => Behind(block, false).Contains(block);
}

/// <summary>Compares a merged file with what the three files say, thing by thing. It gives every fault that it finds, and every point where only a person can decide.</summary>
static class Oracle
{
    /// <summary>In quiet comes what is another thing than a merge of each fact by itself would give, and still no fault. ANSWER.md names these under "Not tried".</summary>
    public static List<string> Faults(Page origin, Page yours, Page theirs, Page merged, List<string>? quiet = null)
    {
        var faults = new List<string>();

        // Steps and settings: none lost, none that nobody wrote, none twice.
        foreach (var tag in new[] { origin, yours, theirs, merged }.SelectMany(page => page.Tagged.Keys).Distinct())
        {
            Page.Block? was = origin.Tagged.GetValueOrDefault(tag), mine = yours.Tagged.GetValueOrDefault(tag), other = theirs.Tagged.GetValueOrDefault(tag), now = merged.Tagged.GetValueOrDefault(tag);
            var stays = was == null ? mine != null || other != null : mine != null && other != null;
            if (stays != (now != null)) { faults.Add($"{tag} {(now == null ? "is gone" : "is there")}"); continue; }
            // Deleted by one side, changed by the other: only a person can say what is right.
            if (!stays && was != null && (mine ?? other) is { } left && (Said(origin, was) != Said(mine == null ? theirs : yours, left) && was.Line != left.Line || was.Note != left.Note || was.Behind != left.Behind || was.Parent!.Label != left.Parent!.Label && was.IsItem)) faults.Add($"{tag} was deleted and changed");
            if (now == null) continue;
            if (now.IsItem || now.IsLane)
            {
                if (!Follows(was?.Parent?.Label, mine?.Parent?.Label, other?.Parent?.Label, now.Parent?.Label) && !StandsBetween(now)) faults.Add($"{tag} stands in {now.Parent?.Label}");
                static string? Called(Page.Block? block) => block == null ? null : block.Name ?? "without a name";
                if (!Follows(Called(was), Called(mine), Called(other), Called(now))) faults.Add($"{tag} is called {now.Name}");
                if (!Follows(was?.Word, mine?.Word, other?.Word, now.Word)) faults.Add($"{tag} is a {now.Word}");
                if (!Follows(was?.Property("tool"), mine?.Property("tool"), other?.Property("tool"), now.Property("tool"))) faults.Add($"{tag} runs {now.Property("tool")}");
                // Behind the brace stands what the one wrote who changed it, or the name that it has now.
                var label = now.Word is "step" or "stage" or "catch" or "finally" or "case" ? "" : "// " + (now.Name ?? now.Word);
                static string? End(Page.Block? block) => block == null ? null : block.Closing == "// " + (block.Name ?? block.Word) ? "its name" : block.Closing;
                if (now.Closing != label && !Follows(was?.Closing, mine?.Closing, other?.Closing, now.Closing) && !Follows(End(was), End(mine), End(other), now.Closing)) faults.Add($"{tag} ends with {now.Closing}");
                if (now.Closing == label && was != null && was.ClosingLine == mine?.ClosingLine && was.ClosingLine == other?.ClosingLine && now.Closing != was.Closing) faults.Add($"{tag} ends with {now.Closing}, which nobody wrote");
                // Whoever put it there saw what it stands in. The other one may not have made something else of that.
                foreach (var (page, against) in new[] { (yours, theirs), (theirs, yours) })
                {
                    if (!now.IsItem || page.Items.GetValueOrDefault(tag) is not { Parent: { } place } put || was?.Parent?.Label == place.Label || against.Items.GetValueOrDefault(tag)?.Parent?.Label == place.Label) continue;
                    // What the other one did while the step was in it already, he did to the step too.
                    var known = Around(was).ToHashSet();
                    known.SymmetricExceptWith(Around(against.Items.GetValueOrDefault(tag) ?? was));
                    var differs = Around(put).ToHashSet();
                    differs.SymmetricExceptWith(Around(now));
                    if (differs.Except(known).Any()) faults.Add($"{tag} was put into {string.Join(", ", Around(put))} and is in {string.Join(", ", Around(now))}");
                    // Another case in a switch changes when the others run, and the else.
                    static string? Lane(Page.Block? block, string id) => block?.Up.FirstOrDefault(at => at.Parent?.Id == id)?.Line;
                    static string Cases(Page page, string id) => string.Join(' ', page.Items[id].Inside.Where(one => one.Word == "case").Select(one => one.Line));
                    foreach (var box in now.Up.Where(at => at.Word == "switch" && put.Up.Any(one => one.Id == at.Id) && Lane(put, at.Id!) != Lane(was, at.Id!))) if (Cases(page, box.Id!) != Cases(merged, box.Id!)) faults.Add($"{tag} was put into {box.Id} with other cases");
                }
            }
            else if (!Follows(was?.Owner.Label, mine?.Owner.Label, other?.Owner.Label, now.Owner.Label)) faults.Add($"{tag} went to {now.Owner.Label}");
            if (!Follows(was?.Note, mine?.Note, other?.Note, now.Note)) faults.Add($"the note of {tag} is {now.Note}");
            if (!Follows(was?.Behind, mine?.Behind, other?.Behind, now.Behind)) faults.Add($"the comment of {tag} is {now.Behind}");
        }

        // One side deleted it, and the other side took something out of it or changed the order in it. Then too, only a person can say
        // what is right. The merged file cannot show it, because what was taken out is gone on both sides.
        foreach (var (tag, was) in origin.Tagged.Where(pair => !merged.Tagged.ContainsKey(pair.Key)))
        {
            var left = new[] { yours, theirs }.Where(page => page.Tagged.ContainsKey(tag)).ToList();
            if (left is not [var page]) continue;
            var held = was.Inside.Where(one => !one.IsItem).Select(one => (one.Word, Tag: origin.Tagged.FirstOrDefault(pair => pair.Value == one).Key)).Where(one => one.Tag != null).ToList();
            foreach (var one in held.Where(one => !page.Tagged.ContainsKey(one.Tag))) faults.Add($"{one.Tag} was taken out of {tag}, which was deleted");
            foreach (var word in held.Where(one => page.Tagged.ContainsKey(one.Tag)).GroupBy(one => one.Word).Where(word => !word.Select(one => page.Tagged[one.Tag].Number).SequenceEqual(word.Select(one => page.Tagged[one.Tag].Number).Order()))) faults.Add($"{tag} was deleted, and its {word.Key} lines changed places");
            // A wire that went because the step at its other end was deleted too says nothing of its own.
            foreach (var wire in origin.Wires.Where(wire => wire.Block.Parent == was && (wire.From.Length == 0 || page.Items.ContainsKey(wire.From.Split(' ')[0]))))
                if (!page.Wires.Exists(one => one.To == wire.To && (wire.How == "rows" ? one.How == "rows" : one.From == wire.From || one.Block.Line == wire.Block.Line))) faults.Add($"the wire {wire.From} was taken from {tag}, which was deleted");
        }

        // Every name in a value and in C#.
        foreach (var (tag, uses) in merged.Values)
        {
            List<Page.Use>? was = origin.Values.GetValueOrDefault(tag), mine = yours.Values.GetValueOrDefault(tag), other = theirs.Values.GetValueOrDefault(tag);
            string? a = Meant(was), b = Meant(mine), c = Meant(other), now = Meant(uses);
            // A line that only one person changed means what it does there. One that nobody changed follows whoever changed the names.
            bool iDid = Text(was) != Text(mine) && a != b, theyDid = Text(was) != Text(other) && a != c;
            var expected = b == null || c == null ? b ?? c : iDid == theyDid ? b == a ? c : c == a || b == c ? b : null : iDid ? b : c;
            if (expected != now) faults.Add($"{tag} means {now} and not {expected ?? "what a person must decide"}");
        }

        // Wires by what they join. The condition belongs to them, and a wire with another condition is the same wire changed. A line
        // that is as it was is the same wire too, also if its name leads nowhere now.
        foreach (var owner in merged.Tagged.Keys.Where(tag => !tag.StartsWith('v')))
        {
            List<Page.Use>? Rows(Page page) => page.Wires.Where(wire => wire.To == owner && wire.How == "rows").Select(wire => new Page.Use(owner, wire.Block, wire.Block.Property("from")!, "from", wire.From)).ToList() is { Count: > 0 } all ? all : null;
            Wire("rows", Rows(origin), Rows(yours), Rows(theirs), Rows(merged));

            var first = Orders(origin, null);
            Dictionary<string, List<Page.Use>> mine = Orders(yours, first), other = Orders(theirs, first), now = Orders(merged, first);
            foreach (var key in first.Keys.Union(mine.Keys).Union(other.Keys).Union(now.Keys)) Wire(key, first.GetValueOrDefault(key), mine.GetValueOrDefault(key), other.GetValueOrDefault(key), now.GetValueOrDefault(key));

            Dictionary<string, List<Page.Use>> Orders(Page page, Dictionary<string, List<Page.Use>>? before)
            {
                var all = new Dictionary<string, List<Page.Use>>();
                foreach (var wire in page.Wires.Where(wire => wire.To == owner && wire.How != "rows"))
                {
                    var key = wire.From.Length > 0 ? wire.From : "? " + wire.Block.Words[1];
                    // The line of before, whose name leads elsewhere now, is still that wire.
                    if (before != null && !before.ContainsKey(key) && before.FirstOrDefault(pair => pair.Value.Exists(one => one.Block.Line == wire.Block.Line)) is { Key: not null } same) key = same.Key;
                    if (!all.TryGetValue(key, out var list)) all[key] = list = [];
                    // What a wire says is its condition, so that stands in the place of the path.
                    list.Add(new(owner, wire.Block, wire.Block.Line, "code", wire.From));
                }
                return all;
            }

            void Wire(string key, List<Page.Use>? was, List<Page.Use>? mine, List<Page.Use>? other, List<Page.Use>? now)
            {
                // Two wires between the same steps on two conditions are two things. Each comes and goes by itself.
                if (new[] { was, mine, other, now }.Any(list => list?.Count > 1))
                {
                    foreach (var one in new[] { was, mine, other, now }.SelectMany(list => list ?? []).Select(wire => Joins([wire])!).Distinct())
                    {
                        bool In(List<Page.Use>? list) => list?.Exists(wire => Joins([wire]) == one) == true;
                        if (In(now) != (In(mine) == In(was) ? In(other) : In(mine))) faults.Add($"the wire {one} of {owner} is {(In(now) ? "there" : "gone")}");
                    }
                    return;
                }
                string? a = Joins(was), b = Joins(mine), c = Joins(other), found = Joins(now);
                bool iDid = Text(was) != Text(mine) && a != b, theyDid = Text(was) != Text(other) && a != c;
                var expected = iDid == theyDid ? b == a ? c : c == a || b == c ? b : "what a person must decide" : iDid ? b : c;
                if (expected != found) faults.Add($"the wire {key} of {owner} is {found} and not {expected}");
            }
            // What it joins and on which condition, without the name.
            static string? Joins(List<Page.Use>? wires) => wires == null ? null : string.Join(" & ", wires.Select(wire => $"{(wire.Kind == "code" ? string.Join(' ', wire.Block.Words[2..]) : "")} {(wire.Means.Length > 0 ? wire.Means : "? " + wire.Block.Words[1])}").Order(StringComparer.Ordinal));
        }

        // Comments that belong to nothing.
        foreach (var comment in new[] { origin, yours, theirs, merged }.SelectMany(page => page.Loose).Distinct())
        {
            int Count(Page page) => page.Loose.Count(one => one == comment);
            if (Count(merged) != Math.Max(0, Count(yours) + Count(theirs) - Count(origin)) && Count(merged) != Math.Max(Count(yours), Count(theirs))) faults.Add($"the comment {comment} is there {Count(merged)} times");
        }

        // What neither side had.
        foreach (var twin in merged.Twins.Except(yours.Twins).Except(theirs.Twins)) faults.Add($"one name in C#: {twin}");
        foreach (var (name, count) in merged.SameNames) if (count > Math.Max(yours.SameNames.GetValueOrDefault(name), theirs.SameNames.GetValueOrDefault(name))) faults.Add($"one name: {name} {count} times");
        foreach (var wire in merged.Strangers.Except(yours.Strangers).Except(theirs.Strangers)) faults.Add($"no neighbours: {wire}");
        if (merged.HasCircle && !yours.HasCircle && !theirs.HasCircle) faults.Add("a circle");
        foreach (var use in merged.Values.Values.SelectMany(uses => uses).Where(use => use.Means.Split(' ') is [_, "step", ..]))
        {
            var id = use.Means.Split(' ')[0];
            int? Waits(Page page) => page.Values.GetValueOrDefault(use.Tag)?.Find(one => one.Means == use.Means) is { } one ? page.Waits(one.Block, id) : null;
            if (Waits(merged) is { } now && !(Waits(yours) <= now) && !(Waits(theirs) <= now) && id != merged.Root.Id) faults.Add($"{use.Tag} no longer waits for {id}");
        }

        // The name is right, but the value can come from another place now. Whoever wrote the line saw where it came from.
        ILookup<string, string>[] from = [.. new[] { origin, yours, theirs }.Select(page => page.Reads.ToLookup(use => $"{use.Tag} {use.Means}", page.ComesFrom))];
        foreach (var use in merged.Reads)
        {
            string key = $"{use.Tag} {use.Means}", now = merged.ComesFrom(use);
            List<string> seen = [.. from.Skip(1).Select(side => side[key].FirstOrDefault()).OfType<string>()];
            if (seen.Count > 0 && (from[0].Contains(key) ? !seen.Contains(now) : seen.Exists(one => one != now))) faults.Add($"{key} comes from {now} and not from {string.Join(" or ", seen)}");
        }

        // A line that all have can get a value over fewer steps than before. If a side took away where it came from, it may not come from there.
        // With another word, such as bind for map, it is another line. Of two names that are one in C#, this takes the first one,
        // so there a step that changed its place would look like another value.
        if (new[] { origin, yours, theirs, merged }.All(page => page.Twins.Count == 0)) foreach (var tag in merged.Reads.Select(use => use.Tag).Distinct().Where(tag => new[] { origin, yours, theirs }.All(page => page.Reads.Any(use => use.Tag == tag && use.Block.Word == merged.Reads.Find(one => one.Tag == tag)!.Block.Word))))
        {
            HashSet<string> mine = yours.Origins(tag), other = theirs.Origins(tag);
            foreach (var one in merged.Origins(tag).Intersect(origin.Origins(tag)).Where(one => !mine.Contains(one) || !other.Contains(one))) faults.Add($"{tag} still comes from {one}");
        }

        // A step that does not run by itself, such as one in a catch, cannot be the only one that fails.
        List<string?> failures = [null, .. merged.Items.Values.Where(item => item != merged.Root && merged.Runs(item.Id!, null)).Select(item => item.Id)];

        // What each value finds when the graph runs. The step behind it may not have run, or a catch took its error.
        ILookup<string, Page.Use>[] written = [.. new[] { origin, yours, theirs }.Select(page => page.Reads.ToLookup(use => $"{use.Tag} {use.Means}"))];
        foreach (var use in merged.Reads)
        {
            var key = $"{use.Tag} {use.Means}";
            // Which of two things a name in C# finds is not decided if both are called the same there. Here a side may take the other one.
            if (use.Kind == "code" && new[] { yours, theirs }.Any(page => page.Twins.Count > 0 && page.Reads.Exists(one => one.Tag == use.Tag && one.Path == use.Path && one.Means != use.Means))) continue;
            Page.Use? first = written[0][key].FirstOrDefault(), mine = written[1][key].FirstOrDefault(), other = written[2][key].FirstOrDefault();
            foreach (var fails in failures)
            {
                var now = merged.Finds(use, fails);
                if (now is "there" or "unread") continue;
                string? Finds(Page page, Page.Use? line, string? step) => line == null ? null : page.Finds(line, Failing(page, step));
                string? was = Finds(origin, first, fails), my = Finds(yours, mine, fails), its = Finds(theirs, other, fails);
                // Both changed it, and one of them so that no step fills it.
                static bool IsNothing(string? finds) => finds == "filled by ";
                // Where a side did not read it, the value must be there, or be one that this side can find there in another run.
                bool Fits(Page page, Page.Use? line, string? finds) => finds == now || finds == "unread" && now != "nothing" && failures.Exists(step => Finds(page, line, step) == now);
                bool fitsMine = Fits(yours, mine, my), fitsOther = Fits(theirs, other, its);
                if (my == null && its == null || (my == null ? fitsOther : its == null ? fitsMine : was == null ? fitsMine && fitsOther : my == was ? fitsOther : its == was ? fitsMine : (fitsMine || fitsOther) && IsNothing(my) == IsNothing(its))) continue;
                faults.Add($"{key} finds {now} if {fails ?? "nothing"} fails");
            }
        }

        // What each two steps wait for, also over other steps. Each side can have taken away another one of two ways.
        foreach (var after in merged.Items.Values.Where(item => item != merged.Root))
            foreach (var before in merged.Items.Values.Where(item => item != merged.Root && !item.Contains(after) && !after.Contains(item)))
            {
                int? Waits(Page page) => page.Items.TryGetValue(after.Id!, out var one) && page.Items.TryGetValue(before.Id!, out var first) && !one.Contains(first) && !first.Contains(one) ? Level(page, one, first) : null;
                // An if around the first one can leave it out, and then the other one runs all the same.
                static int Level(Page page, Page.Block one, Page.Block first) => page.Waits(one, first.Id!) is var wait && wait == 2 && !first.Parent!.Up.Any(at => at.Word is "if" or "switch" && !at.Contains(one)) ? 3 : wait;
                int now = Level(merged, after, before);
                int? was = Waits(origin), mine = Waits(yours), other = Waits(theirs);
                var least = mine is { } my && other is { } its ? my == was ? its : its == was ? my : Math.Min(my, its) : mine ?? other ?? 0;
                if (now < least) faults.Add($"{after.Id} no longer waits for {before.Id}");
                // A side took it away, wholly or to the end only, and it is there all the same.
                if (now > least) (mine < was || other < was ? faults : quiet)?.Add($"{after.Id} still waits for {before.Id}");
            }

        // When each step runs: if nothing fails, and if one step fails. Where a file does not have that step, what
        // is around it fails. No step may run where nobody let it, and if nothing fails, none may be left out. If one
        // fails, a step may be left out only if nobody let it run behind that one. What does not run cannot fail.
        foreach (var fails in failures)
        {
            foreach (var step in merged.Items.Values.Where(item => item != merged.Root && item.Id != fails))
            {
                bool? Runs(Page page) => page.Items.ContainsKey(step.Id!) ? page.Runs(step.Id!, Failing(page, fails)) : null;
                bool now = merged.Runs(step.Id!, fails);
                bool? was = Runs(origin), mine = Runs(yours), other = Runs(theirs);
                if (mine == null && other == null) continue;
                var right = mine == null || other == null ? (mine ?? other)!.Value : mine == was ? other.Value : other == was ? mine.Value : mine.Value && other.Value;
                // It runs, but only if it has begun before the other one fails, although both sides let it run for certain. If only one side
                // has it, that is no fault as long as it can run.
                int? Certain(Page page) => fails == null || !page.Items.ContainsKey(step.Id!) || Failing(page, fails) is not { } from ? null : page.Runs(step.Id!, from) ? page.IsCertain(step.Id!, from) is { } sure ? sure ? 2 : 1 : null : 0;
                if (right && Certain(merged) < 2)
                {
                    int? before = Certain(origin), my = Certain(yours), its = Certain(theirs);
                    if ((my == null || its == null ? now ? 0 : my ?? its : my == before ? its : its == before ? my : Math.Min(my.Value, its.Value)) == 2) { faults.Add($"{step.Id} is no longer sure to run if {fails} fails"); continue; }
                }
                bool RunsBehind(Page page, bool? runs) => runs == true && Failing(page, fails) is { } from && page.Runs(from, from) && !page.Items[from].Contains(page.Items[step.Id!]) && !page.Items[step.Id!].Contains(page.Items[from]) && page.Waits(page.Items[step.Id!], from) > 0;
                if (!now && fails != null && !RunsBehind(yours, mine) && !RunsBehind(theirs, other))
                {
                    if (right) quiet?.Add($"{step.Id} does not run if {fails} fails");
                    continue;
                }
                if (now != right) faults.Add($"{step.Id} {(now ? "runs" : "does not run")} if {fails ?? "nothing"} fails");
            }
        }

        // What stands around each step and does something with it, one thing after another.
        foreach (var step in merged.Items.Values.Where(item => item != merged.Root))
        {
            Page.Block? was = origin.Items.GetValueOrDefault(step.Id!), mine = yours.Items.GetValueOrDefault(step.Id!), other = theirs.Items.GetValueOrDefault(step.Id!);
            // Both put it there, so both saw it.
            if (mine != null && other != null && mine.Parent!.Label == other.Parent!.Label && mine.Parent.Label != was?.Parent!.Label) continue;
            List<string> now = [.. Around(step)];
            foreach (var one in new[] { mine, other, step }.SelectMany(Around).Distinct())
            {
                bool a = Around(was).Contains(one), b = Around(mine).Contains(one), c = Around(other).Contains(one);
                if (now.Contains(one) != (mine == null || other == null ? b || c : b == a ? c : b)) faults.Add($"{step.Id} {(now.Contains(one) ? "is" : "is not")} in {one}");
            }
        }

        // A step can have a transaction, a time limit, a condition, a loop or a catch from any container around it. If both sides have one,
        // there is still one. And if each side changed or took away another one of two, nobody has said that what is left is enough. What
        // a side took away may also not be there again from another container, in the same words or in those that only the other side wrote.
        foreach (var step in merged.Items.Values.Where(item => item != merged.Root && yours.Items.ContainsKey(item.Id!) && theirs.Items.ContainsKey(item.Id!)))
            foreach (var word in new[] { "one-transaction", "time-limit", "retry", "keep-going", "catch", "condition", "loop" })
            {
                Dictionary<string, string> Has(Page page) => page.Items.TryGetValue(step.Id!, out var one) ? Twice(page, one, word).DistinctBy(level => level.Where).ToDictionary(level => level.Where, level => level.What) : [];
                Dictionary<string, string> was = Has(origin), mine = Has(yours), other = Has(theirs), now = Has(merged);
                if (mine.Count > 0 && other.Count > 0 && now.Count == 0) faults.Add($"{step.Id} has no {word} any more");
                List<string> Other(Dictionary<string, string> page) => [.. was.Where(level => page.GetValueOrDefault(level.Key) != level.Value).Select(level => level.Key)];
                List<string> my = Other(mine), its = Other(other), gone = Other(now);
                if (my.Except(its).Intersect(gone).Any() && its.Except(my).Intersect(gone).Any()) faults.Add($"{step.Id} has a {word} on two levels, and each side changed another one");

                foreach (var what in was.Values.Distinct().Where(what => now.ContainsValue(what) && mine.ContainsValue(what) != other.ContainsValue(what))) faults.Add($"{step.Id} still has {what}, which one side took away");
                HashSet<string> open = [.. my.Intersect(its).Where(at => mine.GetValueOrDefault(at) != other.GetValueOrDefault(at))];
                // What one side has and the other one does not, at a place that is new or that both touched.
                List<KeyValuePair<string, string>> New(Dictionary<string, string> page, Dictionary<string, string> against) => [.. page.Where(level => (!was.ContainsKey(level.Key) || open.Contains(level.Key)) && against.GetValueOrDefault(level.Key) != level.Value && now.GetValueOrDefault(level.Key) == level.Value)];
                List<KeyValuePair<string, string>> put = New(mine, other), also = New(other, mine);
                if (open.Count > 0 && put.Count + also.Count > 0) faults.Add($"both took a {word} of {step.Id} away, and it has {string.Join(" and ", put.Concat(also).Select(level => level.Value))} again");
                if (word is "loop" or "retry") foreach (var twice in put.Where(level => !other.ContainsKey(level.Key) && also.Exists(one => one.Value == level.Value && !mine.ContainsKey(one.Key)))) faults.Add($"{step.Id} is in {twice.Value} twice, once from each side");
            }

        // What two steps have in common. A side that put them together, or took them apart, meant both of them.
        bool? Three(bool? was, bool? mine, bool? other) => mine == null || other == null ? mine ?? other : mine == was ? other : other == was ? mine : mine == other ? mine : null;
        var steps = merged.Items.Values.Where(item => !item.Holds).Select(item => item.Id!).ToList();
        foreach (var one in steps) foreach (var two in steps.Where(two => string.CompareOrdinal(one, two) < 0))
        {
            bool HasBoth(Page page) => page.Items.ContainsKey(one) && page.Items.ContainsKey(two);
            List<(string Where, string What, bool IsAny)> In(Page page) => HasBoth(page) ? page.Shares(one, two) : [];
            var (was, mine, other, now) = (In(origin), In(yours), In(theirs), In(merged));
            foreach (var thing in mine.Union(other).Union(now))
            {
                bool Is(List<(string Where, string What, bool IsAny)> all) => thing.IsAny ? all.Exists(own => own.What == thing.What) : all.Contains(thing);
                bool? before = HasBoth(origin) ? Is(was) : null, my = HasBoth(yours) ? Is(mine) : null, its = HasBoth(theirs) ? Is(other) : null;
                // If neither is in it now, they went together, or it is gone, which is compared above.
                if (Three(before, my, its) == true && !Is(now) && merged.Shares(one, one).Contains(thing) != merged.Shares(two, two).Contains(thing)) faults.Add($"{one} and {two} no longer share the {thing.What} of {thing.Where}");
                if (thing.IsAny && before == true && (my == false || its == false) && Is(now)) faults.Add($"{one} and {two} still share a {thing.What}");
            }
        }

        // What a step undoes or restarts for. A container there means every step in it.
        foreach (var fact in new[] { yours, theirs, merged }.SelectMany(page => page.Named).Distinct())
        {
            var words = fact.Split(' ');
            bool? Has(Page page) => page.Items.ContainsKey(words[0]) && page.Items.ContainsKey(words[2]) ? page.Named.Contains(fact) : null;
            if (Has(merged) is { } now && now != (Three(Has(origin), Has(yours), Has(theirs)) ?? false)) faults.Add($"It is {(now ? "" : "not ")}so that {fact}");
        }

        // The graph may not fail with a step if a catch takes the error on both sides.
        foreach (var fails in failures.OfType<string>())
        {
            bool? Ends(Page page) => Failing(page, fails) is { } from && page.Runs(from, from) ? page.IsFailed(from) : null;
            if (Ends(merged) == true && Ends(yours) == false && Ends(theirs) == false) faults.Add($"the graph fails if {fails} fails");
        }

        // A step, or a block such as left in a comparison, reads from one source.
        foreach (var (tag, block) in merged.Tagged)
        {
            int Sources(Page page) => page.Tagged.GetValueOrDefault(tag)?.Inside.Count(one => one.Word is "query" or "table" or "procedure") ?? 0;
            if (Sources(merged) > Math.Max(1, Math.Max(Sources(yours), Sources(theirs)))) faults.Add($"{tag} has {Sources(merged)} sources");
        }

        // Two settings with one word keep the order that they have, or get the one that a side gave them. The same goes for steps that
        // no side moved.
        foreach (var block in merged.Root.All)
        {
            var inside = block.Inside.Select(TagOf).OfType<string>().Where(tag => merged.Tagged[tag] is { Word: not ("in" or "catch" or "finally") }).ToList();
            for (var i = 0; i < inside.Count; i++)
                for (var j = i + 1; j < inside.Count; j++)
                {
                    bool? Before(Page page) => page.Tagged.TryGetValue(inside[i], out var one) && page.Tagged.TryGetValue(inside[j], out var next) && one.Parent!.Label == block.Label && next.Parent!.Label == block.Label && one.Word == merged.Tagged[inside[i]].Word && next.Word == merged.Tagged[inside[j]].Word ? one.Number < next.Number : null;
                    bool? was = Before(origin), mine = Before(yours), other = Before(theirs);
                    var isOneWord = merged.Tagged[inside[i]].Word == merged.Tagged[inside[j]].Word && !merged.Tagged[inside[i]].IsItem;
                    // Each side added one at the same place, so nobody has said which one comes first. These have names, or are a set.
                    if (isOneWord && merged.Tagged[inside[i]].Word is not ("bind" or "map" or "var" or "undoes" or "restart-if-changed" or "into" or "result") && !(merged.Tagged[inside[i]].Word == "output" && block == merged.Root) && mine == null && other == null && !inside[(i + 1)..j].Exists(tag => merged.Tagged[tag].Word == merged.Tagged[inside[i]].Word && yours.Tagged.ContainsKey(tag) && theirs.Tagged.ContainsKey(tag))) faults.Add($"{inside[i]} and {inside[j]} have an order that nobody chose");
                    if (isOneWord ? (mine == null || other == null ? mine ?? other ?? true : mine == other || other == was ? mine : other) == false : was == false && mine == false && other == false) faults.Add($"{inside[i]} and {inside[j]} changed places");
                }
        }
        return faults;

        // Where a file does not have the step, what is around it fails there.
        string? Failing(Page page, string? fails) { for (var at = fails == null ? null : merged.Items[fails]; at != null && at != merged.Root; at = at.Parent) if (at.IsItem && page.Items.ContainsKey(at.Id!)) return at.Id; return null; }

        string? TagOf(Page.Block block) => merged.Tagged.FirstOrDefault(pair => pair.Value == block).Key;

        // Everything around it that does something. A sequence only holds its steps, if it has no transaction and no catch.
        static IEnumerable<string> Around(Page.Block? block)
        {
            for (var at = block?.Parent; at?.Parent != null; at = at.Parent)
            {
                if (at.Word != "sequence") yield return $"{at.Word} {at.Label}";
                if (at.Inside.Exists(one => one.Word == "one-transaction")) yield return $"transaction {at.Label}";
                if (at.Inside.Exists(one => one.Word == "catch")) yield return $"{at.Label} with a catch";
            }
        }

        // Everything of one kind that works on a step: where it stands, and what it says.
        static IEnumerable<(string Where, string What)> Twice(Page page, Page.Block step, string word)
        {
            string? lane = null;
            // Keep going counts only for what stands directly in the container.
            var next = step.Up.Skip(1).FirstOrDefault(at => at.IsItem);
            foreach (var at in step.Up)
            {
                if (at.IsLane)
                {
                    lane = string.Join(' ', at.Words);
                    if (word == "condition" && lane == "catch") yield return (at.Label, lane);
                    continue;
                }
                if (word == "condition" ? at.Word is "if" or "while" or "switch" : word == "loop" && (at.Word is "for-each" or "while"))
                    yield return (at.Id!, $"{at.Word} {(at.Word == "for-each" ? at.Property("in") : at.Words[1])} {lane}");
                // One transaction keeps one connection too.
                foreach (var line in at.Inside.Where(line => line.Word == word && (word != "keep-going" || at == next) || word == "one-transaction" && line.Word == "keep-one-connection")) yield return ($"{at.Id} {line.Word}", line.Line);
                lane = null;
            }
        }

        // A new step between two that the other side wrapped can only stand in that wrapping.
        bool StandsBetween(Page.Block step)
        {
            if (!step.IsItem || origin.Items.ContainsKey(step.Id!) || step.Parent is not { Word: "sequence" } box || origin.Items.ContainsKey(box.Id!) || new[] { yours, theirs }.Count(page => page.Items.ContainsKey(box.Id!)) != 1) return false;
            var maker = yours.Items.ContainsKey(box.Id!) ? theirs : yours;
            if (!maker.Items.TryGetValue(step.Id!, out var there) || there.Parent!.Label != box.Parent!.Label) return false;
            bool Leads(bool forward)
            {
                var reached = new HashSet<string> { step.Id! };
                for (var count = 0; count < reached.Count;) { count = reached.Count; foreach (var wire in merged.Wires) { var (from, to) = (wire.From.Split(' ')[0], wire.To); if (reached.Contains(forward ? from : to)) reached.Add(forward ? to : from); } }
                return reached.Any(id => origin.Items.ContainsKey(id) && merged.Items.TryGetValue(id, out var one) && one.Parent == box);
            }
            return box.Inside.All(one => one.IsItem || one.Word is "after") && Leads(true) && Leads(false);
        }
    }

    static string? Meant(List<Page.Use>? uses) => uses == null ? null : string.Join(" & ", uses.Select(use => use.Means.Length > 0 ? use.Kind is "code" or "map" ? use.Path + " = " + use.Means : use.Means : "? " + use.Path));
    static string? Text(List<Page.Use>? uses) => uses == null ? null : string.Join(" & ", uses.Select(use => $"{use.Kind} {use.Path}"));
    static string Said(Page page, Page.Block block) => page.Values.TryGetValue(page.Tagged.First(pair => pair.Value == block).Key, out var uses) && !block.IsItem ? Meant(uses)! : block.Line;
    static bool Follows(string? was, string? mine, string? other, string? now) => mine == null || other == null ? now == (mine ?? other) : now == (mine == was ? other : other == was || other == mine ? mine : "\0");
}
