using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge;

/// <summary>Steps that something binds to each other. Holder is the container or lane that they are in, or the step that undoes them.</summary>
sealed record Bond(string Key, string Kind, Element Holder, string Said, HashSet<string> Steps)
{
    public const string Transaction = "one-transaction", Connection = "keep-one-connection";

    /// <summary>For these two, any container around both steps does as well as this one.</summary>
    public bool IsShared => Kind is Transaction or Connection;
}

/// <summary>
/// What two steps of one version have to do with each other besides waiting and values: they stand in one transaction, one connection, one
/// turn of a loop or one condition, or one of them undoes the other one. A container only stands for the steps in it here, because each side
/// can put another step into it, or take one out.
/// </summary>
sealed class PairTable
{
    /// <summary>All steps that hold no others, by their key.</summary>
    public Dictionary<string, Element> Steps { get; }
    /// <summary>By the container and what it does with the steps in it.</summary>
    public Dictionary<string, Bond> Together { get; } = [];
    /// <summary>By the step and its word, what it undoes or restarts for.</summary>
    public Dictionary<string, Bond> Undone { get; } = [];

    readonly Dictionary<(string Step, string Kind), List<Bond>> bondsOf = [];
    readonly Version version;

    public PairTable(Version version)
    {
        this.version = version;
        Steps = version.ByKey.Values.Where(element => element is { Kind: ElementKind.Item, Item.HoldsItems: false }).ToDictionary(element => element.Key);
        foreach (var step in Steps.Values)
        {
            Element? lane = null;
            for (var at = step.Parent; at is { Item.IsRoot: false }; at = at.Parent)
            {
                if (at.Kind == ElementKind.Lane) { lane = at; continue; }
                foreach (var (kind, said) in Binds(at))
                {
                    // Two cases of a switch have nothing in common.
                    var holder = kind == "condition" && lane != null ? lane : at;
                    Add(Together, new($"{holder.Key} {kind}", kind, holder, said, []), step.Key);
                }
                lane = null;
            }
        }
        foreach (var bond in Together.Values) foreach (var step in bond.Steps) { if (!bondsOf.TryGetValue((step, bond.Kind), out var all)) bondsOf[(step, bond.Kind)] = all = []; all.Add(bond); }

        var elements = version.ByKey.Values.Where(element => element.Item != null).ToDictionary(element => element.Item!);
        foreach (var use in version.Graph.Uses.Where(use => use.Statement.Name is "undoes" or "restart-if-changed" && use.Target?.Item != null))
        {
            var (owner, word, target) = (elements[use.Owner], use.Statement.Name, use.Target!.Item!);
            // A retry runs all of a Sequence again that is one transaction or keeps one connection, also if only a step in it is undone.
            if (word == "undoes") for (var at = target; at is { IsRoot: false }; at = at.Parent!) if (!at.IsLane && Binds(elements[at]).Any(one => one.Kind == Bond.Connection)) target = at;
            foreach (var step in target.WithAllInside.Where(item => !item.HoldsItems && !use.Owner.Contains(item))) Add(Undone, new($"{owner.Key} {word}", word, owner, "", []), elements[step].Key);
        }

        static void Add(Dictionary<string, Bond> all, Bond bond, string step) { if (!all.TryGetValue(bond.Key, out var there)) all[bond.Key] = there = bond; there.Steps.Add(step); }
    }

    /// <summary>What a container does that its steps have in common. Not Keep going, which each step has by itself.</summary>
    static IEnumerable<(string Kind, string Said)> Binds(Element box)
    {
        if (box.Word is "if" or "switch") yield return ("condition", "");
        if (box.Item!.IsLoop || box.Word == "while") yield return ("loop", "");
        foreach (var (word, raw) in Merger.HowItRuns(box).Select(setting => (setting.Word, Merger.Quote(setting))).Concat(box.Attributes.Select(part => (part.Key, part.Value.Raw))).Where(one => one.Item1 is Bond.Transaction or Bond.Connection or "retry" or "time-limit"))
        {
            yield return (word, raw);
            // A transaction also keeps one connection.
            if (word == Bond.Transaction) yield return (Bond.Connection, raw);
        }
        if (Merger.HasCatch(box)) yield return ("catch", "its catch");
    }

    /// <summary>Whether the two are bound like this. Null if they are not both there.</summary>
    public bool? Has(Bond bond, string one, string other) => !Steps.ContainsKey(one) || !Steps.ContainsKey(other) ? null
        : bond.IsShared ? bondsOf.GetValueOrDefault((one, bond.Kind))?.Exists(own => own.Steps.Contains(other)) == true
        : Together.GetValueOrDefault(bond.Key) is { } same && same.Steps.Contains(one) && same.Steps.Contains(other);

    /// <summary>Whether this step undoes that one. Null if they are not both there.</summary>
    public bool? Undoes(Bond bond, string step) => !version.ByKey.ContainsKey(bond.Holder.Key) || !Steps.ContainsKey(step) ? null : Undone.GetValueOrDefault(bond.Key)?.Steps.Contains(step) == true;
}
