using System.Text.RegularExpressions;

namespace Varia.Proofs.GraphFiles;

/// <summary>An edit that was refused. The file is as it was before.</summary>
public sealed class GraphEditException(string message) : Exception(message);

/// <summary>A place in the file, for a person to look at.</summary>
public sealed record GraphPlace(int Line, string What, string Text);

/// <summary>Something wrong. Its key holds ids where the text says names, so that it stays the same problem after a rename.</summary>
public sealed record GraphProblem(string Key, string Text);

/// <summary>
/// The whole graph, a step, a container, or a lane such as catch. A lane is recognised by its word and has no id. Everything else
/// must have one. Where it is missing, the item is still read as what it is, and that is a problem of the graph.
/// </summary>
public sealed class GraphItem
{
    public required KdlNode Node { get; init; }
    public required GraphItem? Parent { get; init; }
    public required bool IsLane { get; init; }
    public string Word => Node.Name;
    public string? Id => IsLane || Node.Property("id")?.Value.Text is not { Length: > 0 } id ? null : id;
    public string? Name { get; init; }
    public List<GraphItem> Items { get; } = [];
    public bool IsRoot => Parent == null;
    public bool IsContainer => !IsLane && !IsRoot && Word is not ("step" or "stage");
    /// <summary>Its name stands for the current item, so it means something only inside.</summary>
    public bool IsLoop => IsContainer && Word is "for" or "for-each" or "for-each-target";
    public bool HoldsItems => IsLane || IsRoot || IsContainer;
    /// <summary>What its closing line must say: } // extract, or } // if without a name.</summary>
    public string Label => Name ?? Word;
    /// <summary>Its own statements: settings, wires and declarations, but no items and lanes.</summary>
    public List<KdlNode> Settings { get; } = [];
    public IEnumerable<GraphItem> WithAllInside => Items.SelectMany(item => item.WithAllInside).Prepend(this);
    /// <summary>Its id, or its place if it has none: finally of q1 is q1/finally0, and a second case is q1/case1.</summary>
    public string Key => Id ?? (Parent == null ? "" : $"{Parent.Key}/{Word}{Parent.Items.TakeWhile(item => item != this).Count(item => item.Id == null && item.Word == Word)}");
    public bool Contains(GraphItem other) { for (var item = other; item != null; item = item.Parent) if (item == this) return true; return false; }
}

/// <summary>Something that has a name in this file: an item, or a parameter, variable or input.</summary>
public sealed record GraphName(string Name, GraphItem Scope, GraphItem? Item, KdlNode Node);

/// <summary>
/// A place that names an item or a declaration: an order wire, a row wire, or a value such as from=last.Version. Near holds the names
/// that its own statement brings, such as rows orders in a format. They come before all others.
/// </summary>
public sealed record GraphUse(GraphItem Owner, KdlNode Statement, KdlEntry Entry, GraphItem Scope, IReadOnlyList<GraphName> Path, IReadOnlyList<string> Near)
{
    public bool IsOrderWire => Statement.Name == "after" && Owner.Settings.Contains(Statement);
    public bool IsRowWire => Statement.Name == "in" && Entry.Key == "from" && Owner.Settings.Contains(Statement);
    public bool IsWire => IsOrderWire || IsRowWire;
    public bool IsValue => Entry.Key == "from" && !IsRowWire;
    /// <summary>In map Address from=ShipAddress the name is a column of the rows, or a variable. The file cannot tell which, so an edit never changes it.</summary>
    public bool MayBeColumn => Statement.Name == "map" && IsValue;
    public bool IsNear(string path) => Near.Contains(path.Split('.')[0]);
    public GraphName? Target => Path.Count == 0 ? null : Path[^1];
}

/// <summary>
/// What a name stands for, said without the names of steps, so that it can be compared before and after an edit. A step is its id. A
/// parameter or variable is the id of its container, its lane if it is in one, and its own name. IsItem says that a loop's current
/// item is meant. Rest is what the path says behind that, such as .Rows.
/// </summary>
public sealed record GraphMeaning(string Id, string Place, bool IsItem, string Rest);

/// <summary>Where a name stands: the step or container, and the number of the statement and value in it. An edit elsewhere does not change it.</summary>
public readonly record struct GraphSlot(string Id, string Place);

/// <summary>One name in the file and what it means there. Use is null in C#, where the name is one of the paths in the code.</summary>
public sealed record GraphReading(GraphSlot Slot, GraphItem Owner, KdlNode Statement, KdlEntry Entry, GraphUse? Use, GraphMeaning? Meaning);

/// <summary>
/// What an edit was asked to change: the text from Start to End, or the name of a declaration. All else must mean the same
/// afterwards.
/// </summary>
public sealed record GraphAsked(int Start, int End, KdlNode? Renamed = null, string? NewName = null)
{
    public bool Holds(int start, int end) => start >= Start && end <= End;
}

/// <summary>
/// Reads a graph out of KDL: what is inside what, who names whom, and what is wrong with it. It knows only the few words that
/// decide this and takes every other statement as a setting.
/// </summary>
public sealed partial class GraphFile
{
    public const string SameId = "same id", NoId = "no id", DotInName = "dot in name";

    static readonly HashSet<string> LaneWords = ["catch", "finally", "after-batch", "else", "case", "otherwise"];
    /// <summary>These are a step or a container also when somebody forgot the id, and so is every other statement with steps in it.</summary>
    static readonly HashSet<string> ItemWords = ["step", "stage", "sequence", "dataflow", "for", "for-each", "for-each-target", "if", "switch", "while", "install"];
    static readonly HashSet<string> DeclarationWords = ["parameter", "var", "input"];
    /// <summary>Their first argument is C#, so they have no name.</summary>
    static readonly HashSet<string> WordsWithoutName = ["if", "while", "switch", "case"];
    /// <summary>The arguments of these statements are names of steps, containers or variables.</summary>
    static readonly HashSet<string> NamingWords = ["after", "undoes", "restart-if-changed", "into"];
    static readonly HashSet<string> CodeKeys = ["value", "in", "key"];

    public KdlDocument Document { get; }
    public GraphItem Root { get; }
    /// <summary>In the order of the file, the graph itself first. No lanes.</summary>
    public IReadOnlyList<GraphItem> Items { get; }
    public IReadOnlyList<GraphUse> Uses { get; }
    /// <summary>What is wrong with the graph although it is KDL. An edit may leave these, but never add one.</summary>
    public IReadOnlyList<GraphProblem> Problems { get; }

    readonly Dictionary<GraphItem, Dictionary<string, GraphName>> names = [], codeNames = [];
    readonly Dictionary<KdlEntry, GraphUse> useOf = new(ReferenceEqualityComparer.Instance);

    public GraphFile(KdlDocument document)
    {
        Document = document;
        var top = document.Nodes.Where(node => !node.Disabled).ToList();
        if (top.Count != 1 || top[0].Name is not ("graph" or "blueprint")) throw document.Error("A graph file holds one graph or blueprint", top.Count > 1 ? top[1].Start : top.Count == 1 ? top[0].Start : 0);
        Root = Read(top[0], null, false);
        var all = Root.WithAllInside.ToList();
        Items = all.Where(item => !item.IsLane).ToList();
        foreach (var scope in all.Where(item => item.HoldsItems))
        {
            names[scope] = NamesIn(scope);
            codeNames[scope] = [];
            foreach (var name in names[scope].Values) codeNames[scope].TryAdd(CodeName(name.Name), name);
        }
        Uses = all.SelectMany(UsesOf).ToList();
        foreach (var use in Uses) useOf[use.Entry] = use;
        Problems = FindProblems(all).DistinctBy(problem => problem.Key).ToList();
    }

    public GraphItem Item(string id) => Items.FirstOrDefault(item => item.Id == id) ?? throw new GraphEditException($"There is no step with the id {id}");

    static GraphItem Read(KdlNode node, GraphItem? parent, bool lane)
    {
        var item = new GraphItem
        {
            Node = node, Parent = parent, IsLane = lane,
            Name = lane || WordsWithoutName.Contains(node.Name) ? null : node.Arguments.FirstOrDefault() is { Value.Kind: KdlValueKind.Text } name ? name.Value.Text : null
        };
        if (!item.HoldsItems) { item.Settings.AddRange(node.Children); return item; }
        foreach (var child in node.Children)
        {
            if (IsItem(child)) item.Items.Add(Read(child, item, false));
            else if (LaneWords.Contains(child.Name)) item.Items.Add(Read(child, item, true));
            else if (HoldsAnItem(child)) item.Items.Add(Read(child, item, false));
            else item.Settings.Add(child);
        }
        return item;
    }

    static bool IsItem(KdlNode node) => node.Property("id") != null || ItemWords.Contains(node.Name);

    static bool HoldsAnItem(KdlNode node) => node.Children.Any(inner => IsItem(inner) || HoldsAnItem(inner));

    static Dictionary<string, GraphName> NamesIn(GraphItem scope)
    {
        var found = new Dictionary<string, GraphName>();
        foreach (var node in scope.Settings) if (DeclarationWords.Contains(node.Name) && node.Arguments.FirstOrDefault()?.Value is { Kind: KdlValueKind.Text } name) found.TryAdd(name.Text, new GraphName(name.Text, scope, null, node));
        foreach (var item in scope.Items) if (item.Name != null) found.TryAdd(item.Name, new GraphName(item.Name, scope, item, item.Node));
        return found;
    }

    // --- Who names whom ---

    IEnumerable<GraphUse> UsesOf(GraphItem item)
    {
        foreach (var entry in item.Node.Entries) if (Use(item, item.Node, entry, item.Node) is { } use) yield return use;
        foreach (var setting in item.Settings) foreach (var (node, entry) in EntriesIn(setting)) if (Use(item, node, entry, setting) is { } use) yield return use;
    }

    static IEnumerable<(KdlNode Node, KdlEntry Entry)> EntriesIn(KdlNode node) =>
        node.Entries.Select(entry => (node, entry)).Concat(node.Children.SelectMany(EntriesIn));

    GraphUse? Use(GraphItem owner, KdlNode statement, KdlEntry entry, KdlNode setting)
    {
        if (entry.Disabled || entry.Value.Kind != KdlValueKind.Text) return null;
        var names = entry.Key == "from" || entry.Key == null && NamingWords.Contains(statement.Name) && statement != owner.Node;
        if (!names) return null;
        // A wire of a container starts beside it. Its other settings also see what is inside.
        var wire = setting.Name is "after" or "in" && setting != owner.Node;
        var scope = ScopeOf(owner, setting);
        // rows orders is a name that only its own statement knows, such as format, and other rows beside it. A wire never means it.
        var around = setting == owner.Node ? [] : setting.Name == "rows" ? owner.Settings : [setting];
        var near = around.SelectMany(EntriesIn).Where(other => other.Node.Name == "rows" && other.Entry is { Key: null, Disabled: false } && other.Node != statement).Select(other => other.Entry.Value.Text).ToList();
        var use = new GraphUse(owner, statement, entry, scope, [], near);
        return use.IsNear(entry.Value.Text) ? use : use with { Path = Resolve(entry.Value.Text, scope, entry.Key == "from" && !wire, this.names) };
    }

    /// <summary>Where the names in a statement are looked up first. A wire and the line of the item itself stand beside it, its other settings also see what is inside.</summary>
    static GraphItem ScopeOf(GraphItem owner, KdlNode setting) => owner.IsRoot || owner.HoldsItems && setting != owner.Node && setting.Name is not ("after" or "in") ? owner : owner.Parent!;

    /// <summary>
    /// Finds the first name from the inside out. A name behind it, as in extract.keep, is looked up in that container. But inside a
    /// loop, a value that names the loop means its current item, so order.lines is a field there and never the step lines.
    /// </summary>
    static IReadOnlyList<GraphName> Resolve(string path, GraphItem from, bool isValue, Dictionary<GraphItem, Dictionary<string, GraphName>> names)
    {
        var parts = path.Split('.');
        for (var scope = from; scope != null; scope = scope.Parent)
        {
            if (!scope.HoldsItems || !names[scope].TryGetValue(parts[0], out var found)) continue;
            var chain = new List<GraphName> { found };
            for (var i = 1; i < parts.Length && chain[^1].Item is { HoldsItems: true } container && !(isValue && container.IsLoop && container.Contains(from)); i++)
            {
                // A step in a lane has no name outside that lane: whether it ran at all depends on how the rest ended.
                if (!names[container].TryGetValue(parts[i], out var inner) || inner.Item == null) break;
                chain.Add(inner);
            }
            return chain;
        }
        return [];
    }

    /// <summary>
    /// What this path means, or would mean, in the place of a use. In a map, a step or container without a field behind it is no value,
    /// so there the name is a column.
    /// </summary>
    public GraphMeaning? Meaning(GraphUse use, string path, GraphAsked? asked = null)
    {
        var (id, place) = PlaceOf(use.Owner);
        if (use.IsNear(path)) return new GraphMeaning(id, $"{place}/rows", false, path);
        var meaning = Meaning(path, use.Scope, use.IsValue, asked: asked);
        return use.MayBeColumn && meaning is { Place: "", IsItem: false, Rest: "" } ? null : meaning;
    }

    /// <summary>What a path means from here, or null if it names nothing in this file. C# uses the same rules, and its own spelling of a name.</summary>
    public GraphMeaning? Meaning(string path, GraphItem from, bool isValue, bool code = false, GraphAsked? asked = null)
    {
        var chain = Resolve(path, from, isValue, code ? codeNames : names);
        if (chain.Count == 0) return null;
        var target = chain[^1];
        var (id, place) = PlaceOf(target.Item ?? target.Scope);
        if (target.Item == null) place += $"/{target.Node.Name} {(asked?.Renamed == target.Node ? asked.NewName : target.Name)}";
        return new GraphMeaning(id, place, isValue && target.Item is { IsLoop: true } loop && loop.Contains(from), string.Concat(path.Split('.').Skip(chain.Count).Select(part => "." + part)));
    }

    /// <summary>The id of an item, and for a lane its place in the container with that id.</summary>
    static GraphSlot PlaceOf(GraphItem item)
    {
        if (item.Id != null || item.Parent == null) return new(item.Id ?? "", "");
        var (id, place) = PlaceOf(item.Parent);
        return new(id, $"{place}/{item.Word}{item.Parent.Items.TakeWhile(other => other != item).Count(other => other.Id == null && other.Word == item.Word)}");
    }

    /// <summary>
    /// Every name in the file with what it means: in values, in wires, and in C#, where a word inside a string counts too, because only
    /// the compiler can tell. What was asked to change is left out. That and the wires that were cut do not count in the numbers of the
    /// slots, so what stays has the same number before and after.
    /// </summary>
    public IEnumerable<GraphReading> Readings(GraphAsked? asked = null, IReadOnlySet<KdlNode>? cut = null)
    {
        foreach (var item in Root.WithAllInside)
        {
            var (id, place) = PlaceOf(item);
            foreach (var reading in In(item.Node, item.Node, place + "/", false)) yield return reading;
            var numbers = new Dictionary<string, int>();
            foreach (var setting in item.Settings.Where(setting => asked?.Holds(setting.Start, setting.End) != true && cut?.Contains(setting) != true))
            {
                // Wires come and go, so they are counted apart from the settings.
                var kind = setting.Name switch { "after" => "after", "in" => $"in {setting.Arguments.FirstOrDefault()?.Value.Text}", _ => "" };
                var number = numbers[kind] = numbers.GetValueOrDefault(kind) + 1;
                foreach (var reading in In(setting, setting, $"{place}/{number} {kind}", true)) yield return reading;
            }

            IEnumerable<GraphReading> In(KdlNode node, KdlNode setting, string at, bool deep)
            {
                var entries = node.Entries.Where(entry => !entry.Disabled).ToList();
                for (var i = 0; i < entries.Count; i++)
                {
                    var entry = entries[i];
                    if (asked?.Holds(entry.Start, entry.End) == true) continue;
                    var slot = $"{at}:{entry.Key}{entries.Take(i).Count(other => other.Key == entry.Key)}";
                    var scope = ScopeOf(item, setting);
                    if (useOf.GetValueOrDefault(entry) is { } use)
                        yield return new(new(id, slot), item, node, entry, use, Meaning(use, entry.Value.Text, asked));
                    else if (entry.Value.Kind == KdlValueKind.Text && (entry.Key != null ? CodeKeys.Contains(entry.Key) : WordsWithoutName.Contains(node.Name)))
                    {
                        var number = 0;
                        foreach (Match match in CodePath().Matches(entry.Value.Text))
                            yield return new(new(id, $"{slot}~{number++}"), item, node, entry, null, Meaning(string.Join('.', Word().Matches(match.Value).Select(word => word.Value)), scope, true, true, asked));
                    }
                }
                if (deep) foreach (var (child, i) in node.Children.Select((child, i) => (child, i))) foreach (var reading in In(child, setting, $"{at}.{i}", true)) yield return reading;
            }
        }
    }

    /// <summary>What a wire is, without the names of steps: what it leads to, on which condition or into which input, and from what.</summary>
    public string WireKey(GraphUse use, GraphAsked? asked = null)
    {
        var (id, place) = PlaceOf(use.Owner);
        var how = use.IsRowWire ? "rows " + use.Statement.Arguments.FirstOrDefault()?.Value.Text : string.Join(' ', use.Statement.Entries.Where(entry => !entry.Disabled && entry.Key != null).Select(entry => $"{entry.Key}={entry.Value.Text}").Order(StringComparer.Ordinal));
        return $"{id}{place} {how} {Meaning(use, use.Entry.Value.Text, asked)?.ToString() ?? use.Entry.Value.Text}";
    }

    // --- What is wrong ---

    IEnumerable<GraphProblem> FindProblems(List<GraphItem> all)
    {
        static GraphProblem Problem(string kind, GraphItem at, string with, string text) => new($"{kind} {at.Key} {with}", text);
        foreach (var item in all.Where(item => !item.IsLane && item.Id == null)) yield return Problem(NoId, item, "", $"Line {KdlText.Position(Document.Text, item.Node.Start).Line}: {(item.Name == null ? item.Word : $"{item.Word} {item.Name}")} has no id");
        foreach (var same in all.Where(item => item.Id != null).GroupBy(item => item.Id).Where(group => group.Count() > 1)) yield return Problem(SameId, same.First(), "", $"The id {same.Key} is there {same.Count()} times");
        // A path is divided at its dots, so "a.b" would be taken for the b of a.
        foreach (var name in names.Values.SelectMany(scope => scope.Values).Where(name => name.Name.Contains('.')))
            yield return Problem(DotInName, name.Item ?? name.Scope, name.Name, $"Line {KdlText.Position(Document.Text, name.Node.Start).Line}: the name {name.Name} has a dot, so nothing can name it");
        foreach (var scope in all.Where(item => item.HoldsItems))
        {
            var here = scope.Items.Where(item => item.Name != null).Select(item => item.Name!).Concat(scope.Settings.Where(node => DeclarationWords.Contains(node.Name)).Select(node => node.Arguments.FirstOrDefault()?.Value.Text ?? "")).ToList();
            foreach (var same in here.GroupBy(name => name))
                for (var times = 2; times <= same.Count(); times++) yield return Problem("same name", scope, $"{same.Key} {times}", $"The name {same.Key} is there {(times == 2 ? "twice" : $"{times} times")} in {Say(scope)}");
            for (var outer = scope.Parent; outer != null; outer = outer.Parent)
                foreach (var name in here.Where(names[outer].ContainsKey)) yield return Problem("hidden name", scope, name, $"The name {name} in {Say(scope)} hides the one in {Say(outer)}");
            foreach (var circle in Circles(scope)) yield return Problem("circle", scope, circle, $"The wires between {circle} in {Say(scope)} make a circle");
        }
        foreach (var item in all.Where(item => item.Parent?.Word == "dataflow" && item.HoldsItems && !item.IsLane)) yield return Problem("container in flow", item, "", $"{Say(item)} is in a Data Flow, which holds only row steps");
        foreach (var use in Uses)
        {
            var (owner, inFlow) = (use.Owner, use.Owner.Parent?.Word == "dataflow");
            if (use.IsOrderWire && inFlow) yield return Problem("order in flow", owner, "", $"{Say(owner)} has an order wire inside a Data Flow");
            if (use.IsOrderWire && use.Target is { } before && (before.Item == null || before.Scope != owner.Parent)) yield return Problem("no neighbours", owner, before.Item?.Key ?? before.Name, $"The order wire from {before.Name} to {Say(owner)} does not join two neighbours");
            if (Root.Word == "graph" && use.IsRowWire && !inFlow) yield return Problem("rows outside", owner, "", $"{Say(owner)} takes rows outside a Data Flow");
            if (use.IsRowWire && use.Target is { Item: { } source } && source.Parent != owner.Parent && source.Word != "stage") yield return Problem("no stage", owner, source.Key, $"The row wire from {source.Name} to {Say(owner)} leaves a Data Flow without a Stage");
        }
        if (Root.Word == "graph") foreach (var stage in all.Where(item => item.Word == "stage" && item.Parent?.Word != "dataflow")) yield return Problem("stage outside", stage, "", $"{Say(stage)} is outside a Data Flow");
    }

    static string Say(GraphItem item) => item.IsLane ? $"{item.Word} of {Say(item.Parent!)}" : item.Name != null ? $"{item.Name} ({item.Id ?? "no id"})" : $"{item.Word} ({item.Id ?? "no id"})";

    /// <summary>The items of a scope that wait for each other. Each of them can be reached from itself.</summary>
    IEnumerable<string> Circles(GraphItem scope)
    {
        var next = Uses.Where(use => (use.IsOrderWire || use.IsRowWire) && use.Owner.Parent == scope && use.Target?.Item?.Parent == scope).ToLookup(use => use.Target!.Item!, use => use.Owner);
        var inCircle = scope.Items.Where(start =>
        {
            var seen = new HashSet<GraphItem>();
            var open = new Stack<GraphItem>(next[start]);
            while (open.TryPop(out var item)) if (item == start) return true; else if (seen.Add(item)) foreach (var after in next[item]) open.Push(after);
            return false;
        }).Select(item => item.Key).ToList();
        if (inCircle.Count > 0) yield return string.Join(", ", inCircle);
    }

    public GraphPlace Place(int at, string what, string text) => new(KdlText.Position(Document.Text, at).Line, what, text);

    /// <summary>A name such as batch-size is batchSize in C#.</summary>
    public static string CodeName(string name) => DashAndLetter().Replace(name, match => match.Groups[1].Value.ToUpperInvariant());

    /// <summary>A path in C#, such as a.b.Rows or a?.b. In f().a the a is something else, but not in the range 0..a.b.</summary>
    [GeneratedRegex(@"(?<!\w)(?<!(?<!\.)\.\s*)\w+(?:\s*[?!]?\s*\.\s*\w+)*")]
    private static partial Regex CodePath();

    [GeneratedRegex(@"\w+")]
    private static partial Regex Word();

    [GeneratedRegex("-(.)")]
    private static partial Regex DashAndLetter();
}
