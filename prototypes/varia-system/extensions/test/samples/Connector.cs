using Varia.Proof.Words;

namespace Samples;

/// <summary>The extension that others build on. It uses the first version of the library.</summary>
public sealed class Connector
{
    public string Greet(string name) => Greeting.For(name);

    /// <summary>As the core would pass it on: without its type.</summary>
    public static object Open() => new Connector();
}
