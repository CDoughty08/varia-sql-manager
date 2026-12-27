namespace Varia.Proofs.GraphMerge;

/// <summary>
/// Something that the merge does not decide. About is the step and the part of it, and Key the same with ids, for a program. Yours
/// and Theirs say what each side did. Merged says what would be wrong with the file that comes out otherwise.
/// </summary>
public sealed record Question(string Key, string About, string Yours, string Theirs, string? Merged = null)
{
    public Question Swapped => this with { Yours = Theirs, Theirs = Yours };
    public override string ToString() => $"{About}. You {Yours}. They {Theirs}.{(Merged == null ? "" : $" {Merged}.")}";
}

/// <summary>Either the text of the merged file, or the questions, at least one.</summary>
public sealed record MergeResult(string? Text, IReadOnlyList<Question> Questions);
