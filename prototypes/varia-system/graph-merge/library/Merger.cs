using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge;

/// <summary>
/// Merges two versions of a graph file that come from the same one. It has three parts that do not trust each other. This one
/// decides, for each thing in the three files, what the merged file has to say. Writer writes a file out of it. MeaningCheck reads
/// that file again and compares it with what was decided. Only a file without a difference is handed out.
/// Nothing here may depend on which side is yours, so every tie is broken by the text itself.
/// </summary>
public sealed class Merger
{
    readonly Version origin, yours, theirs;
    readonly Dictionary<string, int> rules = [];
    readonly List<Question> questions = [];
    readonly Dictionary<string, Decision> decided = [];

    Merger(string origin, string yours, string theirs)
    {
        (this.origin, this.yours, this.theirs) = (new(origin), new(yours), new(theirs));
        Version.AssignKeys([this.origin, this.yours, this.theirs], this.origin, rules);
    }

    public static byte[]? Merge(byte[] origin, byte[] yours, byte[] theirs, out IReadOnlyList<Question> questions)
    {
        var texts = new List<string>();
        var problems = new List<string?>();
        foreach (var bytes in new[] { origin, yours, theirs })
        {
            try { texts.Add(KdlText.Decode(bytes)); problems.Add(null); }
            catch (KdlException error) { problems.Add(error.Message); }
        }
        questions = Unread(problems);
        if (questions.Count > 0) return null;
        var result = Merge(texts[0], texts[1], texts[2]);
        questions = result.Questions;
        return result.Text == null ? null : KdlText.Encode(result.Text);
    }

    public static MergeResult Merge(string origin, string yours, string theirs)
    {
        // The byte order mark and the kind of line end belong to the whole file, so they are decided for the whole file.
        var mark = Either(HasMark(origin), HasMark(yours), HasMark(theirs));
        var lineEnd = Either(LineEnd(origin), LineEnd(yours), LineEnd(theirs));
        string[] texts = [.. new[] { origin, yours, theirs }.Select(text => WithLineEnd(HasMark(text) ? text[1..] : text, lineEnd))];
        if (Unread([.. texts.Select(Problem)]) is { Count: > 0 } unread) return new(null, unread);
        var result = new Merger(texts[0], texts[1], texts[2]).Run();
        return result.Text == null ? result : result with { Text = (mark ? "\uFEFF" : "") + result.Text };

        static bool HasMark(string text) => text.StartsWith('\uFEFF');
        static string LineEnd(string text) { var pairs = text.Split("\r\n").Length - 1; return pairs > text.Count(c => c == '\n') - pairs ? "\r\n" : "\n"; }
        static string WithLineEnd(string text, string lineEnd) => LineEnd(text) == lineEnd ? text : text.Replace("\r\n", "\n").Replace("\n", lineEnd);
        static T Either<T>(T origin, T yours, T theirs) => EqualityComparer<T>.Default.Equals(yours, origin) ? theirs : yours;
    }

    /// <summary>What must be corrected in a file before anything can be told apart in it: the same that S0-05 refuses to edit.</summary>
    static string? Problem(string text)
    {
        try
        {
            var graph = new GraphFile(KdlReader.Read(text));
            string[] kinds = [GraphFile.SameId, GraphFile.NoId, GraphFile.DotInName];
            if (graph.Problems.FirstOrDefault(problem => kinds.Any(kind => problem.Key.StartsWith(kind, StringComparison.Ordinal))) is { } wrong) return wrong.Text;
            // The merge makes keys out of the ids, with other characters between the parts.
            if (graph.Items.FirstOrDefault(item => item.Id is { } id && !id.All(c => char.IsLetterOrDigit(c) || c is '-' or '_' or '.')) is { } strange) return $"The id {strange.Id} of {strange.Label} has a character that is no letter, digit, dash, dot or underscore";
            _ = new Version(text);
            return null;
        }
        catch (Exception error) when (error is KdlException or GraphEditException) { return error.Message; }
    }

    /// <summary>What must be corrected before a merge, in the origin, yours and theirs. Both sides share one question, so that it is the same from both.</summary>
    static List<Question> Unread(IReadOnlyList<string?> problems)
    {
        List<Question> unread = [];
        if (problems[1] != null || problems[2] != null) unread.Add(new("unread", "One of the files cannot be merged before it is corrected", Say(problems[1]), Say(problems[2])));
        if (problems[0] != null) unread.Add(new("unread origin", $"The version that both began with cannot be read: {problems[0]}", "changed it", "changed it"));
        return unread;

        static string Say(string? problem) => problem == null ? "do not matter here" : $"have this in the file: {problem}";
    }

    MergeResult Run()
    {
        foreach (var key in origin.ByKey.Keys.Union(yours.ByKey.Keys).Union(theirs.ByKey.Keys).ToList()) Decide(key);
        PutBetween();
        foreach (var one in decided.Values.Where(one => one.Exists)) CheckHome(one);
        AskAboutDeleted();
        AskAboutTogether();
        AskAboutContainers();
        AskAboutAround();
        if (questions.Count == 0)
        {
            var text = new Writer(decided, origin, yours, theirs).Write();
            questions.AddRange(new MeaningCheck(decided, rules, origin, yours, theirs).Compare(text));
            if (questions.Count == 0) return new(text, []);
        }
        return new(null, questions.DistinctBy(question => question.Key).OrderBy(question => question.Key, StringComparer.Ordinal).ToList());
    }

    // --- One thing at a time ---

    void Decide(string key)
    {
        Element? was = origin.ByKey.GetValueOrDefault(key), mine = yours.ByKey.GetValueOrDefault(key), other = theirs.ByKey.GetValueOrDefault(key);
        var one = decided[key] = new Decision { Key = key, Was = was, Mine = mine, Other = other, Exists = was == null || mine != null && other != null };
        if (!one.Exists) return;
        // Added on both sides under one id or word. If they are not the same, they are not mixed.
        if (was == null && mine != null && other != null && mine.Kind is ElementKind.Item or ElementKind.Statement && mine!.Signature != other!.Signature)
        {
            one.IsTwoThings = true;
            if (!Outer(one).Any(outer => outer.IsTwoThings)) Ask(one, "", $"added {All(mine)}", $"added {All(other)}");
            return;
        }
        if (Outer(one).Any(outer => outer.IsTwoThings)) return;
        one.Home = Pick(was?.Parent is { } a ? Part.Of(a.Key) : null, mine?.Parent is { } b ? Part.Of(b.Key) : null, other?.Parent is { } c ? Part.Of(c.Key) : null, one)?.Content;
        if (one.Home == null && (mine ?? other)!.Parent != null) Ask(one, " home", MovedTo(mine!), MovedTo(other!));
        if (was?.Item == null && mine?.Item == null && other?.Item == null)
        {
            one.Head = Merged(" value", element => element.Head, "");
            // Another format, and a column in the format of before.
            if (was != null && mine != null && other != null && mine.Head?.Content != other.Head?.Content)
            {
                bool iDid = Changed(was.Head, mine.Head), theyDid = Changed(was.Head, other.Head);
                List<string> myInside = SettingsChanged(was, mine, other).ToList(), theirInside = SettingsChanged(was, other, mine).ToList();
                if (iDid && !theyDid && theirInside.Count > 0) Ask(one, " inside", $"changed it to {Quote(mine)}", $"changed {string.Join(", ", theirInside)} in it");
                if (theyDid && !iDid && myInside.Count > 0) Ask(one, " inside", $"changed {string.Join(", ", myInside)} in it", $"changed it to {Quote(other)}");
            }
        }
        else
        {
            foreach (var name in new[] { was, mine, other }.SelectMany(element => element?.Attributes.Keys ?? Enumerable.Empty<string>()).Distinct().Order(StringComparer.Ordinal)) one.Attributes[name] = Merged(" " + name, element => element.Attributes.GetValueOrDefault(name), name);
            // What it runs, and the settings for that, belong together.
            if (was != null && mine != null && other != null)
            {
                bool[] changed = [.. new[] { mine, other }.Select(side => Version.KindAttributes.Any(name => Changed(was.Attributes.GetValueOrDefault(name), side.Attributes.GetValueOrDefault(name))))];
                var same = Version.KindAttributes.All(name => mine.Attributes.GetValueOrDefault(name)?.Content == other.Attributes.GetValueOrDefault(name)?.Content);
                List<string>[] settings = [changed[0] && same ? [] : SettingsChanged(was, mine, other).ToList(), changed[1] && same ? [] : SettingsChanged(was, other, mine).ToList()];
                if (!same && (changed[0] && changed[1] || changed[0] && settings[1].Count > 0 || changed[1] && settings[0].Count > 0)) Ask(one, " kind", Say(0, mine), Say(1, other));
                string Say(int side, Element element) => changed[side] ? $"changed what it runs to {Quote(element)}" : "changed " + string.Join(", ", settings[side]);
            }
        }
        one.Note = Merged(" note", element => element.Note, "note");
        one.Behind = Merged(" comment", element => element.Behind, "comment");
        one.Close = PickClose(was, mine, other) is { } close ? new(close, close) : Merged(" closing comment", element => element.Close, "comment");
        one.Blank = Either(element => element.Blank);
        one.Open = Either(element => element.Open);
        one.Tail = Either(element => element.Tail);
        one.Deeper = Either(element => element.Parent == null ? null : Part.Of(element.Deeper));

        Picked? Merged(string part, Func<Element, Part?> of, string what)
        {
            Part? a = was == null ? null : of(was), b = mine == null ? null : of(mine), c = other == null ? null : of(other);
            // What only one side has is taken as it is. Then the other side has nothing to say.
            if (was == null && (mine == null || other == null)) return (b ?? c) is { } only ? new(only, only) : null;
            var picked = Pick(a, b, c, one);
            if (picked == null && (a ?? b ?? c) != null && !(b == null && c == null) && IsConflict(a, b, c)) Ask(one, part, Did(a, b, what, mine!), Did(a, c, what, other!));
            return picked;
        }

        Part? Either(Func<Element, Part?> of)
        {
            Part? a = was == null ? null : of(was), b = mine == null ? null : of(mine), c = other == null ? null : of(other);
            if (mine == null || other == null) return b ?? c;
            return b?.Raw == a?.Raw ? c : c?.Raw == a?.Raw || b?.Raw == c?.Raw ? b : Longer(b, c);
        }
    }

    static Part? Longer(Part? one, Part? other) => one == null ? other : other == null ? one : one.Raw.Length != other.Raw.Length ? one.Raw.Length > other.Raw.Length ? one : other : string.CompareOrdinal(one.Raw + one.Outside, other.Raw + other.Outside) <= 0 ? one : other;

    /// <summary>A person changed it if the text and the meaning are different. A rename elsewhere changes only one of them.</summary>
    public static bool Changed(Part? was, Part? now) => was?.Raw != now?.Raw && was?.Content != now?.Content;

    static bool IsConflict(Part? was, Part? mine, Part? other) => Changed(was, mine) == Changed(was, other) && mine?.Content != other?.Content && (Changed(was, mine) || mine?.Content != was?.Content && other?.Content != was?.Content);

    /// <summary>The text to write and what it must mean, which can come from two sides: one renamed a step, the other changed the condition of a wire from it.</summary>
    static Picked? Pick(Part? was, Part? mine, Part? other, Decision one)
    {
        if (one.Was == null && (one.Mine == null || one.Other == null)) return (mine ?? other) is { } only ? new(only, only) : null;
        if (IsConflict(was, mine, other)) return null;
        bool iDid = Changed(was, mine), theyDid = Changed(was, other);
        if (iDid != theyDid) return (iDid ? mine : other) is { } changed ? new(changed, changed) : null;
        var raw = IsSame(mine, other) ? Moved(was, mine, other) : IsSame(mine, was) ? other : IsSame(other, was) ? mine : Longer(mine, other);
        var meant = mine?.Content == was?.Content ? other : mine;
        return raw == null || meant == null ? null : new(raw, meant);

        static bool IsSame(Part? one, Part? other) => one == null ? other == null : one.IsWrittenLike(other);
    }

    /// <summary>
    /// What stands behind a closing brace says something else as soon as the container is renamed: it was its name, and now it is a
    /// comment. So here the text decides who changed it, and the text and the meaning come from one side.
    /// </summary>
    static Part? PickClose(Element? was, Element? mine, Element? other)
    {
        if (was?.Close is not { } a || mine?.Close is not { } b || other?.Close is not { } c) return null;
        bool iDid = !b.IsWrittenLike(a), theyDid = !c.IsWrittenLike(a);
        if (iDid != theyDid) return iDid ? b : c;
        // It reads the same on both sides, so it is what it is for the one who renamed the container.
        return !b.IsWrittenLike(c) ? null : b.Content == c.Content ? Moved(a, b, c) : b.Content == a.Content ? c : b;
    }

    /// <summary>
    /// Of two pieces that are written alike, the one that its side put into another indentation. A line left of its step stays where it is
    /// there, but it would move along if the piece came from the other side.
    /// </summary>
    public static Part? Moved(Part? was, Part? mine, Part? other) =>
        mine == null || other == null || mine.Indentation == was?.Indentation ? other : other.Indentation == was?.Indentation ? mine
        : mine.Indentation.Length != other.Indentation.Length ? mine.Indentation.Length > other.Indentation.Length ? mine : other : string.CompareOrdinal(mine.Indentation, other.Indentation) <= 0 ? mine : other;

    IEnumerable<string> SettingsChanged(Element was, Element now, Element against) =>
        was.Children.Concat(now.Children).Where(child => child.Kind == ElementKind.Statement && !child.IsWire && child.Word is not ("title" or "doc")).Select(child => child.Key).Distinct()
            .Where(key => { var (before, after) = (was.Children.Find(child => child.Key == key), now.Children.Find(child => child.Key == key)); return before?.Signature != after?.Signature && (before == null || after == null || Changed(before.Head, after.Head) || before.Children.Count + after.Children.Count > 0) && after?.Signature != against.Children.Find(child => child.Key == key)?.Signature; })
            .Select(key => Name((was.Children.Find(child => child.Key == key) ?? now.Children.Find(child => child.Key == key))!));

    // --- Several things together ---

    /// <summary>
    /// A new step between two others that the other side put in a new container. It waits for one of them and the other waits for it, so
    /// it can stand nowhere else. That holds only for a container that does nothing but hold steps: in a loop or a transaction the step
    /// would do something else than its author saw, so then the wires no longer fit, and that is asked.
    /// </summary>
    void PutBetween()
    {
        foreach (var (side, against) in new[] { (yours, theirs), (theirs, yours) })
        {
            foreach (var box in against.ByKey.Values.Where(box => box is { Kind: ElementKind.Item, Item.IsContainer: true, Word: "sequence" } && !origin.ByKey.ContainsKey(box.Key) && !side.ByKey.ContainsKey(box.Key) && decided[box.Key].Home != null))
            {
                if (box.Attributes.Keys.Any(name => name is not ("word" or "name" or "title" or "id"))) continue;
                if (box.Children.Any(child => child.Kind == ElementKind.Lane || child.Kind == ElementKind.Statement && child.Word is not ("after" or "title" or "doc"))) continue;
                var home = box.Parent!.Key;
                var moved = box.Children.Where(child => child.Kind == ElementKind.Item && side.ByKey.TryGetValue(child.Key, out var there) && there.Parent!.Key == home).Select(child => child.Key).ToHashSet();
                var wires = side.Graph.Uses.Where(use => use.IsOrderWire && use.Target?.Item is { Parent: { } parent } && parent == use.Owner.Parent).Select(use => (From: "#" + use.Target!.Item!.Id, To: "#" + use.Owner.Id)).ToList();
                HashSet<string> added = side.ByKey.Values.Where(one => one.Kind == ElementKind.Item && one.Parent!.Key == home && !origin.ByKey.ContainsKey(one.Key) && !against.ByKey.ContainsKey(one.Key)).Select(one => one.Key).ToHashSet();
                HashSet<string> behind = Reached(moved, wire => wire.From, wire => wire.To), before = Reached(moved, wire => wire.To, wire => wire.From);
                foreach (var key in behind.Intersect(before)) decided[key].Home = box.Key;

                HashSet<string> Reached(HashSet<string> from, Func<(string From, string To), string> start, Func<(string From, string To), string> end)
                {
                    var found = new HashSet<string>();
                    for (var more = true; more;)
                    {
                        more = false;
                        foreach (var wire in wires) if ((from.Contains(start(wire)) || found.Contains(start(wire))) && added.Contains(end(wire)) && found.Add(end(wire))) more = true;
                    }
                    return found;
                }
            }
        }
    }

    readonly Dictionary<string, (List<string> Mine, List<string> Other)> aboutDeleted = [];

    /// <summary>What still exists needs a container that still exists. Two moves can also put two containers into each other.</summary>
    void CheckHome(Decision one)
    {
        if (one.Home == null || one.IsTwoThings || Outer(one).Any(outer => outer.IsTwoThings)) return;
        if (decided.TryGetValue(one.Home, out var home) && !home.Exists) { AboutDeleted(home, one, one.Was == null ? "added" : "moved"); return; }
        var seen = new HashSet<string>();
        for (var at = one; at is { Home: { } next }; at = decided[next])
            if (!seen.Add(at.Key)) { if (at == one) Ask(one, " home", MovedTo(one.Mine!), MovedTo(one.Other!), "Together, these two moves would put each container into the other"); return; }
    }

    void AboutDeleted(Decision gone, Decision one, string what)
    {
        var isMine = gone.Mine == null;
        var top = Top(gone, isMine);
        var place = (isMine ? one.Other : one.Mine) ?? one.Was!;
        // Its settings and what is in it go without saying when the step itself is new.
        if (what == "added" && place.Parent is { } parent && !origin.ByKey.ContainsKey(parent.Key)) return;
        if (!aboutDeleted.TryGetValue(top.Key, out var lists)) aboutDeleted[top.Key] = lists = ([], []);
        (isMine ? lists.Other : lists.Mine).Add($"{what} {(place.Kind == ElementKind.Item || place.Parent == null || what != "removed" && place.Parent.Key == top.Key ? Name(place) : $"{Name(place)} of {Owner(place)}")}");
    }

    /// <summary>The outermost thing that this side deleted together with it.</summary>
    Decision Top(Decision gone, bool isMine)
    {
        for (var at = gone.Was?.Parent; at != null; at = at.Parent) if (decided[at.Key] is { Exists: false } outer && (isMine ? outer.Mine : outer.Other) == null) gone = outer;
        return gone;
    }

    /// <summary>One side deleted it. If the other side changed something about it, or in it, that is one question for all of it.</summary>
    void AskAboutDeleted()
    {
        foreach (var gone in decided.Values.Where(one => one is { Exists: false, Was.Kind: not ElementKind.Loose } && (one.Mine != null) != (one.Other != null)))
        {
            Element was = gone.Was!, left = (gone.Mine ?? gone.Other)!;
            List<string> what = [];
            if (was.Kind == ElementKind.Statement ? Changed(was.Head, left.Head) : false) what.Add("");
            foreach (var name in was.Attributes.Keys.Union(left.Attributes.Keys)) if (Changed(was.Attributes.GetValueOrDefault(name), left.Attributes.GetValueOrDefault(name))) what.Add(name == "word" ? "kind" : name);
            if (Changed(was.Note, left.Note)) what.Add("note");
            if (Changed(was.Behind, left.Behind) || Changed(was.Close, left.Close)) what.Add("comment");
            var isMine = gone.Mine == null;
            var top = Top(gone, isMine);
            if (was.Parent!.Key != left.Parent!.Key) what.Add("place");
            what.AddRange(OtherOrder(was, left).Select(word => $"order of {word}"));
            foreach (var one in was.Children.Where(child => IsTakenOut(child, left))) AboutDeleted(gone, decided[one.Key], "removed");
            if (what.Count == 0) continue;
            if (!aboutDeleted.TryGetValue(top.Key, out var lists)) aboutDeleted[top.Key] = lists = ([], []);
            var name2 = was.Kind == ElementKind.Item || top == gone ? Name(was) : $"{Name(was)} of {Owner(was)}";
            (isMine ? lists.Other : lists.Mine).Add("changed " + string.Join(" and ", what.Select(part => part.Length == 0 ? name2 : $"the {part} of {name2}")));
        }
        foreach (var (key, (mine, other)) in aboutDeleted)
        {
            var one = decided[key];
            string deleted = one.Was!.Kind == ElementKind.Item ? "deleted it" : "removed it";
            Ask(one, " deleted", one.Mine == null ? deleted : string.Join(", ", mine.Distinct().Order(StringComparer.Ordinal)), one.Other == null ? deleted : string.Join(", ", other.Distinct().Order(StringComparer.Ordinal)));
        }
    }

    /// <summary>
    /// A setting, wire or lane that is gone from what one side kept. Both files are without it, since the other side deleted all of it, so
    /// nothing else would notice this change. A wire goes along with the step that it came from, and says nothing of its own then.
    /// </summary>
    static bool IsTakenOut(Element child, Element left) =>
        child.Kind is ElementKind.Statement or ElementKind.Lane && !left.Children.Exists(one => one.Key == child.Key)
        && !(child.IsWire && child.Head!.Entries.Select(entry => entry.Meaning).OfType<GraphMeaning>().FirstOrDefault() is { } from && !left.Version.Graph.Items.Any(item => item.Id == from.Id));

    /// <summary>The words of the settings and lanes that stand in another order now.</summary>
    static IEnumerable<string> OtherOrder(Element was, Element now) =>
        was.Children.Where(child => child.Kind is ElementKind.Statement or ElementKind.Lane && !child.IsWire && now.Children.Exists(one => one.Key == child.Key)).GroupBy(child => child.Word)
            .Where(group => !now.Children.Select(child => child.Key).Where(key => group.Any(child => child.Key == key)).SequenceEqual(group.Select(child => child.Key))).Select(group => group.Key);

    /// <summary>A step reads from one of these. The merge knows of no other settings that exclude each other.</summary>
    static readonly string[] Sources = ["query", "table", "procedure"];

    /// <summary>Both sides took the same setting away, and one of them put another one there: a table for a query. The other may have put a procedure there, or nothing.</summary>
    void AskAboutTogether()
    {
        // Also in a block of a step, such as left and right of a comparison.
        foreach (var step in decided.Values.Where(one => one is { Was.Kind: ElementKind.Item or ElementKind.Lane or ElementKind.Statement, Mine: not null, Other: not null }))
        {
            HashSet<string> Settings(Element element) => element.Children.Where(child => child.Kind == ElementKind.Statement && !child.IsWire).Select(child => child.Key).ToHashSet();
            HashSet<string> was = Settings(step.Was!), mine = Settings(step.Mine!), other = Settings(step.Other!);
            var gone = was.Where(key => !mine.Contains(key) && !other.Contains(key)).ToList();
            List<string> added = mine.Except(was).Except(other).ToList(), theirsAdded = other.Except(was).Except(mine).ToList();
            // Where a step had no source, each side can give it one.
            if (Sources.Any(added.Select(key => yours.ByKey[key].Word).Contains) && Sources.Any(theirsAdded.Select(key => theirs.ByKey[key].Word).Contains) && !Sources.Any(was.Select(key => origin.ByKey[key].Word).Contains))
            {
                string Gave(List<string> keys, Version version) => "gave it " + string.Join(", ", keys.Select(key => version.ByKey[key]).Where(one => Sources.Contains(one.Word)).Select(Quote));
                Ask(step, " source", Gave(added, yours), Gave(theirsAdded, theirs));
                continue;
            }
            if (gone.Count == 0 || added.Count + theirsAdded.Count == 0) continue;
            var before = Name(origin.ByKey[gone.Order(StringComparer.Ordinal).First()]);
            string Put(List<string> keys, Version version) => keys.Count == 0 ? $"removed {before}" : $"put {string.Join(", ", keys.Select(key => Quote(version.ByKey[key])))} in the place of {before}";
            Ask(step, " instead of " + before, Put(added, yours), Put(theirsAdded, theirs));
        }
    }

    /// <summary>
    /// One side makes a loop or a transaction of a container, or changes its list or condition, and the other side puts a step into it.
    /// That step would run in another way than its author saw.
    /// </summary>
    void AskAboutContainers()
    {
        foreach (var box in decided.Values.Where(one => one is { Was.Item: { IsContainer: true, IsRoot: false }, Mine: not null, Other: not null }).ToList())
        {
            string Runs(Element element) => string.Join('\n', element.Attributes.Where(attribute => attribute.Key is not ("name" or "title" or "id")).Select(attribute => $"{attribute.Key} {attribute.Value.Content}")
                .Concat(HowItRuns(element).Select(child => child.Signature)).Append(HasCatch(element) ? "catch" : "").Append(Cases(element)).Order(StringComparer.Ordinal));
            // A rename elsewhere changes the meaning and not the text, so it is no change here.
            bool IsOther(Element side) => box.Was!.Attributes.Keys.Union(side.Attributes.Keys).Any(name => name is not ("name" or "title" or "id") && Changed(box.Was.Attributes.GetValueOrDefault(name), side.Attributes.GetValueOrDefault(name)))
                || HasCatch(box.Was) != HasCatch(side) || Cases(box.Was) != Cases(side)
                || HowItRuns(box.Was).Concat(HowItRuns(side)).Select(child => child.Key).Distinct().Any(key => { Element? before = box.Was.Children.Find(child => child.Key == key), after = side.Children.Find(child => child.Key == key); return before?.Signature != after?.Signature && (before == null || after == null || Changed(before.Head, after.Head) || before.Children.Count + after.Children.Count > 0); });
            List<string> New(Version side) => side.ByKey.Values.Where(one => one.Kind == ElementKind.Item && In(one) is { } place && place != (origin.ByKey.TryGetValue(one.Key, out var was) ? In(was) : null) && decided[one.Key].Exists).Select(one => $"put {Name(one)} into it").Order(StringComparer.Ordinal).ToList();
            // The container or the lane of it that holds this, or null.
            string? In(Element one) { for (var at = one; at.Parent != null; at = at.Parent) if (at.Parent.Key == box.Key) return at.Kind == ElementKind.Lane ? at.Key : box.Key; return null; }
            string How(Element side) => $"changed how it runs: {Quote(side)}{string.Concat(HowItRuns(side).Select(setting => ", " + Quote(setting)))}{(HasCatch(side) == HasCatch(box.Was!) ? "" : HasCatch(side) ? ", with a catch" : ", without a catch")}{(Cases(side) == Cases(box.Was!) ? "" : ", with " + Cases(side))}";

            if (Runs(box.Mine!) == Runs(box.Other!)) continue;
            bool iDid = IsOther(box.Mine!), theyDid = IsOther(box.Other!);
            List<string> mine = New(yours), other = New(theirs);
            if (!(iDid && other.Count > 0 || theyDid && mine.Count > 0)) continue;
            Ask(box, " runs", string.Join(", ", (iDid ? [How(box.Mine!)] : Array.Empty<string>()).Concat(mine).DefaultIfEmpty("left it")), string.Join(", ", (theyDid ? [How(box.Other!)] : Array.Empty<string>()).Concat(other).DefaultIfEmpty("left it")));
        }
    }

    /// <summary>The settings of a container that say how all in it runs, such as one-transaction or a retry.</summary>
    public static IEnumerable<Element> HowItRuns(Element box) => box.Children.Where(child => child.Kind == ElementKind.Statement && !child.IsWire && child.Word is not ("title" or "doc" or "var" or "parameter" or "input"));

    /// <summary>An error of a step in it stops there. A finally only adds steps behind the others, so it changes nothing for them.</summary>
    public static bool HasCatch(Element box) => box.Children.Exists(child => child is { Kind: ElementKind.Lane, Word: "catch" });

    /// <summary>The cases of a switch in their order. A new one takes something away from those behind it, and from the else.</summary>
    static string Cases(Element box) => string.Join(", ", box.Children.Where(child => child is { Kind: ElementKind.Lane, Word: "case" }).Select(Quote));

    /// <summary>A container that does more than hold steps. A lane is one too: what is in it runs only on a failure, or in one case.</summary>
    static bool IsSpecial(Element box) => box.Kind == ElementKind.Lane || box.Kind == ElementKind.Item && !box.Item!.IsRoot && (box.Word != "sequence" || box.Attributes.Keys.Any(name => name is not ("word" or "name" or "title" or "id")) || HowItRuns(box).Any() || HasCatch(box));

    /// <summary>
    /// One side puts a step somewhere, and the other side puts what is around it into a loop, a transaction or a lane, or takes it out of
    /// one. Here too the step would run in another way than its author saw.
    /// </summary>
    void AskAboutAround()
    {
        foreach (var (side, against) in new[] { (yours, theirs), (theirs, yours) })
        {
            var found = new SortedDictionary<string, (SortedSet<string> Put, SortedSet<string> Did)>(StringComparer.Ordinal);
            foreach (var one in side.ByKey.Values.Where(one => one.Kind == ElementKind.Item && !one.Item!.IsRoot && IsPut(one) && !Around(one).Any(IsPut)))
            {
                List<string> here = [], there = [];
                here.AddRange(Around(one).Select(outer => outer.Key));
                for (var at = decided[one.Key].Home; at != null && there.Count <= decided.Count; at = decided[at].Home) if (decided[at].Exists) there.Add(at); else { there.Clear(); break; }
                // Without a place there is a question about that already.
                if (there.LastOrDefault() != "file") continue;
                // If the other side did it with this step already inside, it knew what it does with it.
                List<string> into = there.Except(here).Where(IsAnySpecial).Where(key => !IsIn(against, one, key)).ToList();
                List<string> outOf = here.Except(there).Where(IsAnySpecial).Where(key => !(IsIn(origin, one, key) && against.ByKey.ContainsKey(one.Key) && !IsIn(against, one, key))).ToList();
                if (into.Count + outOf.Count == 0) continue;
                var moved = one;
                while (moved.Parent!.Key == decided[moved.Key].Home) moved = moved.Parent;
                if (!found.TryGetValue(moved.Key, out var lists)) found[moved.Key] = lists = (new(StringComparer.Ordinal), new(StringComparer.Ordinal));
                lists.Put.Add(moved == one ? "put it there" : $"put {Name(one)} into it");
                foreach (var key in into) lists.Did.Add($"put it into {Said(key)}");
                foreach (var key in outOf) lists.Did.Add($"took it out of {Said(key)}");
            }
            foreach (var (key, lists) in found)
            {
                string put = string.Join(", ", lists.Put), did = string.Join(", ", lists.Did);
                Ask(decided[key], " around", side == yours ? put : did, side == yours ? did : put);
            }

            // If both put it into the same place, the other side saw what it did.
            bool IsPut(Element one) => one is { Kind: ElementKind.Item, Item.IsRoot: false } && decided[one.Key].Exists && one.Parent!.Key != origin.ByKey.GetValueOrDefault(one.Key)?.Parent!.Key && one.Parent.Key != against.ByKey.GetValueOrDefault(one.Key)?.Parent!.Key;
        }

        static IEnumerable<Element> Around(Element one) { for (var at = one.Parent; at != null; at = at.Parent) yield return at; }
        static bool IsIn(Version version, Element one, string key) => version.ByKey.TryGetValue(one.Key, out var there) && Around(there).Any(outer => outer.Key == key);
        bool IsAnySpecial(string key) => new[] { decided[key].Mine, decided[key].Other }.Any(element => element != null && IsSpecial(element));
        string Said(string key) => decided[key].Named is var element && element.Kind == ElementKind.Lane ? $"{Quote(element)} of {Owner(element)}" : Quote(element);
    }

    // --- In words ---

    void Ask(Decision one, string part, string mine, string other, string? merged = null) => questions.Add(new(one.Key + part, About(one, part), mine, other, merged));

    IEnumerable<Decision> Outer(Decision one)
    {
        for (var at = (one.Mine ?? one.Other ?? one.Was)!.Parent; at != null; at = at.Parent) if (decided.TryGetValue(at.Key, out var outer)) yield return outer;
    }

    static string About(Decision one, string part)
    {
        var element = one.Named;
        var where = element.Kind == ElementKind.Item ? Name(element) : $"{Name(element)} of {Owner(element)}";
        return part switch { " deleted" or "" or " value" or " inside" => Upper(where), " home" => $"The place of {where}", " kind" => $"What {where} runs", " runs" => $"What is in {where}", " around" => $"What is around {where}", " source" => $"What {where} reads", _ when part.StartsWith(" instead", StringComparison.Ordinal) => $"The settings of {where}", _ => $"The{part} of {where}" };
    }

    static string Upper(string text) => char.ToUpperInvariant(text[0]) + text[1..];

    public static string Name(Element element) => element.Kind switch
    {
        ElementKind.File => "the file",
        ElementKind.Item => $"{element.Word} {element.Item!.Name}".TrimEnd(),
        ElementKind.Lane => element.Word,
        ElementKind.Loose => $"the comment {Short(element.Head!.Content)}",
        _ => Version.CanRepeat(element.Word) && element.Node!.Arguments.FirstOrDefault() is { } name ? $"{element.Word} {name.Value.Text}" : element.Word
    };

    public static string Owner(Element element)
    {
        for (var at = element.Parent; at != null; at = at.Parent) if (at.Kind == ElementKind.Item) return Name(at);
        return "the file";
    }

    /// <summary>With its comments and the first line of all in it, because two new things can differ only there.</summary>
    static string All(Element element) => Short(string.Join(' ', new[] { element.Note?.Raw, element.Head!.Raw, element.Behind?.Content }.Where(part => !string.IsNullOrEmpty(part)))) + (element.Children.Count == 0 ? "" : $" with {string.Join(", ", element.Children.Select(Quote))}");
    public static string Quote(Element element) => Short(element.Head!.Raw);
    static string Short(string text) { var line = string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)); return line.Length > 120 ? line[..120] + "..." : line; }

    static string MovedTo(Element element) => element.Parent!.Kind == ElementKind.File ? "left it" : $"put it into {(element.Parent.Kind == ElementKind.Item ? Name(element.Parent) : $"{Name(element.Parent)} of {Owner(element.Parent)}")}";

    static string Did(Part? was, Part? now, string what, Element element) =>
        now == null ? "removed it" : was?.Content == now.Content ? "left it" : was?.Raw == now.Raw ? $"changed what a name in {Short(now.Raw)} means" : was == null ? $"wrote {Short(now.Raw)}" : what is "note" or "comment" ? $"changed it to {Short(now.Raw)}" : $"changed it from {Short(was.Raw)} to {Short(now.Raw)}";
}

/// <summary>The text that is written, and the piece that says what it must mean there.</summary>
public sealed record Picked(Part Raw, Part Meant)
{
    public string Content => Meant.Content;
}

/// <summary>What the merged file has to say about one thing, and what the three files say.</summary>
public sealed class Decision
{
    public required string Key { get; init; }
    public required Element? Was { get; init; }
    public required Element? Mine { get; init; }
    public required Element? Other { get; init; }
    public required bool Exists { get; init; }
    public bool IsTwoThings { get; set; }
    /// <summary>The key of what holds it.</summary>
    public string? Home { get; set; }
    public Picked? Head { get; set; }
    public Dictionary<string, Picked?> Attributes { get; } = [];
    public Picked? Note { get; set; }
    public Picked? Behind { get; set; }
    public Picked? Close { get; set; }
    public Part? Blank { get; set; }
    public Part? Open { get; set; }
    public Part? Tail { get; set; }
    public Part? Deeper { get; set; }
    public ElementKind Kind => (Mine ?? Other ?? Was)!.Kind;
    /// <summary>The version that gives it its name in a question. It is the same if the sides are swapped.</summary>
    public Element Named => Was ?? (Mine == null ? Other! : Other == null ? Mine : string.CompareOrdinal(Told(Mine), Told(Other)) <= 0 ? Mine : Other);
    /// <summary>Everything that a question or the writer takes from the named version, since the line alone can be the same in both.</summary>
    static string Told(Element element) => $"{element.Head?.Raw}\0{Merger.Owner(element)}\0{element.Indentation}";
}
