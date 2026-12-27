namespace Varia.Proof.Words;

/// <summary>An object that extensions can hand to each other.</summary>
public sealed record Card(string Text);

public static class Greeting
{
#if SECOND
    // The first version has no such method. Code for the second one that got the first one fails here.
    public static string For(string name, string mark) => $"Good day, {name}{mark}";
#else
    public static string For(string name) => $"Hello {name}";
#endif
}
