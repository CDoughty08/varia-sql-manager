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

/// <summary>A place that names an item or a declaration: an order wire, a row wire, or a value such as from=last.Version.</summary>
public sealed record GraphUse(GraphItem Owner, KdlNode Statement, KdlEntry Entry, GraphItem Scope, IReadOnlyList<GraphName> Path)
{
    public bool IsOrderWire => Statement.Name == "after" && Owner.Settings.Contains(Statement);
    public bool IsRowWire => Statement.Name == "in" && Entry.Key == "from" && Owner.Settings.Contains(Statement);
    /// <summary>A value inside a loop that means the loop's current item, or a field of it.</summary>
    public bool IsItem => Entry.Key == "from" && !IsRowWire && Target?.Item is { IsLoop: true } loop && loop.Contains(Scope);
    public GraphName? Target => Path.Count == 0 ? null : Path[^1];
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

    readonly Dictionary<GraphItem, Dictionary<string, GraphName>> names = [];

    public GraphFile(KdlDocument document)
    {
        Document = document;
        var top = document.Nodes.Where(node => !node.Disabled).ToList();
        if (top.Count != 1 || top[0].Name is not ("graph" or "blueprint")) throw document.Error("A graph file holds one graph or blueprint", top.Count > 1 ? top[1].Start : top.Count == 1 ? top[0].Start : 0);
        Root = Read(top[0], null, false);
        var all = Root.WithAllInside.ToList();
        Items = all.Where(item => !item.IsLane).ToList();
        foreach (var scope in all.Where(item => item.HoldsItems)) names[scope] = NamesIn(scope);
        Uses = all.SelectMany(UsesOf).ToList();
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
        var scope = owner.HoldsItems && !wire && setting != owner.Node || owner.IsRoot ? owner : owner.Parent!;
        var first = entry.Value.Text.Split('.')[0];
        // rows orders is a name that only its own statement knows, such as format, and other rows beside it. A wire never means it.
        var near = setting == owner.Node ? [] : setting.Name == "rows" ? owner.Settings : [setting];
        if (near.SelectMany(EntriesIn).Any(other => other.Node.Name == "rows" && other.Entry is { Key: null, Disabled: false } && other.Entry.Value.Text == first && other.Node != statement)) return new GraphUse(owner, statement, entry, scope, []);
        return new GraphUse(owner, statement, entry, scope, Resolve(entry.Value.Text, scope, isValue: entry.Key == "from" && !wire));
    }

    /// <summary>
    /// Finds the first name from the inside out. A name behind it, as in extract.keep, is looked up in that container. But inside a
    /// loop, a value that names the loop means its current item, so order.lines is a field there and never the step lines.
    /// </summary>
    IReadOnlyList<GraphName> Resolve(string path, GraphItem from, bool isValue)
    {
        var parts = path.Split('.');
        for (var scope = from; scope != null; scope = scope.Parent)
        {
            if (!scope.HoldsItems || !names[scope].TryGetValue(parts[0], out var found)) continue;
            var chain = new List<GraphName> { found };
            for (var i = 1; i < parts.Length && chain[^1].Item is { HoldsItems: true } container && !(isValue && container.IsLoop && container.Contains(from)); i++)
            {
                if (Inside(container, parts[i]) is not { } inner) break;
                chain.Add(inner);
            }
            return chain;
        }
        return [];
    }

    /// <summary>A step in a lane has no name outside that lane: whether it ran at all depends on how the rest ended.</summary>
    GraphName? Inside(GraphItem container, string name) => names[container].TryGetValue(name, out var found) && found.Item != null ? found : null;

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
            foreach (var same in here.GroupBy(name => name).Where(group => group.Count() > 1)) yield return Problem("same name", scope, same.Key, $"The name {same.Key} is there twice in {Say(scope)}");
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

    public IEnumerable<GraphName> Names => names.Values.SelectMany(scope => scope.Values);

    /// <summary>The C# in this file, in the order of the file, with the item that it belongs to.</summary>
    public IEnumerable<(GraphItem Item, KdlNode Node, KdlEntry Entry)> Code() =>
        Root.WithAllInside.SelectMany(item => item.Settings.SelectMany(EntriesIn).Concat(item.Node.Entries.Select(entry => (Node: item.Node, Entry: entry))).Select(place => (Item: item, place.Node, place.Entry)))
            .Where(place => !place.Entry.Disabled && place.Entry.Value.Kind == KdlValueKind.Text)
            .Where(place => place.Entry.Key != null ? CodeKeys.Contains(place.Entry.Key) : WordsWithoutName.Contains(place.Node.Name))
            .OrderBy(place => place.Entry.Start);

    /// <summary>
    /// Whether C# seems to use this path, such as a.b in a.b.Rows. In x.a.b it is something else, but not in the range 0..a.b.
    /// A word inside a C# string counts too, because only the compiler can tell.
    /// </summary>
    public static bool UsedIn(string code, IEnumerable<string> path) =>
        Regex.IsMatch(code, $@"(?<!\w)(?<!(?<!\.)\.){string.Join(@"\s*[?!]?\s*\.\s*", path.Select(name => Regex.Escape(CodeName(name))))}(?!\w)", RegexOptions.CultureInvariant);

    public GraphPlace Place(int at, string what, string text) => new(KdlText.Position(Document.Text, at).Line, what, text);

    /// <summary>A name such as batch-size is batchSize in C#.</summary>
    public static string CodeName(string name) => DashAndLetter().Replace(name, match => match.Groups[1].Value.ToUpperInvariant());

    [GeneratedRegex("-(.)")]
    private static partial Regex DashAndLetter();
}
