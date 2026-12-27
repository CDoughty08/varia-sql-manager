using Varia.Proof.Shared;
using Varia.Proof.Words;

namespace Samples;

/// <summary>Builds on Connector, and gets an object of it from outside.</summary>
public sealed class Script : ISample
{
    public object? Given { get; set; }

    public string Run(string input) => $"{((Connector)Given!).Greet(input)}, {Greeting.For(input)} ({typeof(Greeting).Assembly.GetName().Version})";
}
