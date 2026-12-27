using Varia.Proof.Shared;
using Varia.Proof.Words;

namespace Samples;

public sealed class SecondWords : ISample
{
    public string Run(string input) => $"{Greeting.For(input, "!")} ({typeof(Greeting).Assembly.GetName().Version})";
}
