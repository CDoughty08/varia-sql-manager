using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge;

public enum ElementKind { File, Item, Lane, Statement, Loose }

/// <summary>
/// One value of a statement. Content says what it means and not how it is written: a name is what it stands for, by id, so it is the
/// same before and after a rename. C#, and the name in a map, are never rewritten, so there the text counts too.
/// </summary>
public sealed record EntryPart(KdlEntry Entry, GraphUse? Use, GraphMeaning? Meaning, string Meant, bool CanRewrite, string Content, IReadOnlyList<GraphReading> Readings);

/// <summary>
/// A piece of a file that is merged as a whole. Raw is its text without the indentation of its element, and Content is what it means.
/// Only a piece that differs in both was changed by a person. One that differs in Raw alone is written in another way.
/// </summary>
public sealed record Part(string Raw, string Content, Version? From, int Start, int End, string Indentation, IReadOnlyList<EntryPart> Entries)
{
    /// <summary>Which of its lines begin left of the element. Two texts that differ only there have the same Raw.</summary>
    public string Outside { get; init; } = "";
    public bool IsWrittenLike(Part? other) => other != null && Raw == other.Raw && Outside == other.Outside;

    public static Part Of(string text) => new(text, text, null, 0, 0, "", []);

    /// <summary>Its text in a place with this indentation. Where nothing moved, these are the bytes of the file it comes from.</summary>
    public string Write(string indentation) => From == null ? indentation + Raw : From.Shifted(Start, End, Indentation, indentation);
}

/// <summary>A step, container, lane, statement or loose comment of one version, with the pieces that it is written in.</summary>
public sealed class Element
{
    public required Version Version { get; init; }
    public required ElementKind Kind { get; init; }
    public required Element? Parent { get; init; }
    public KdlNode? Node { get; init; }
    public GraphItem? Item { get; init; }
    /// <summary>The same in all versions for what is the same thing. A step has its id. Everything else is known by its place in a step and its words.</summary>
    public string Key { get; set; } = "";
    public string Word => Node?.Name ?? "";
    public string Indentation { get; init; } = "";
    public int At { get; init; }
    public List<Element> Children { get; } = [];
    public IEnumerable<Element> All => Children.SelectMany(child => child.All).Prepend(this);

    /// <summary>Its first line up to the brace. For a statement on several lines, or with its block on one line, all of it.</summary>
    public Part? Head { get; set; }
    /// <summary>The name, the word and every property of a step, container or lane, each by itself.</summary>
    public Dictionary<string, Part> Attributes { get; } = [];
    public Part? Note { get; set; }
    public Part? Blank { get; set; }
    public Part? Open { get; set; }
    public Part? Behind { get; set; }
    public Part? Tail { get; set; }
    public Part? Close { get; set; }

    public bool IsWire => Kind == ElementKind.Statement && Parent!.Kind is ElementKind.Item or ElementKind.Lane && Word is "after" or "in" && Parent is { Kind: not ElementKind.Statement };
    /// <summary>Begins the Deeper of a line that starts left of what holds it, or with other characters. No indentation has it.</summary>
    public const char Beside = '\0';
    /// <summary>What it adds to the indentation of what holds it, or all of its own if the two have nothing in common.</summary>
    public string Deeper => Indentation.StartsWith(Parent!.Indentation, StringComparison.Ordinal) ? Indentation[Parent.Indentation.Length..] : Beside + Indentation;

    /// <summary>Everything that it says, with its settings and lanes, but without the steps inside.</summary>
    public string Signature => string.Join('\n', Attributes.OrderBy(one => one.Key, StringComparer.Ordinal).Select(one => $"{one.Key}={one.Value.Content}").Append(Kind == ElementKind.Statement ? Head!.Content : "").Append(Note?.Content).Append(Behind?.Content).Append(Close?.Content)
        .Concat(Children.Where(child => child.Kind != ElementKind.Item).Select(child => child.Kind == ElementKind.Loose ? child.Key : child.Key + "{" + child.Signature + "}").Order(StringComparer.Ordinal)));
}
