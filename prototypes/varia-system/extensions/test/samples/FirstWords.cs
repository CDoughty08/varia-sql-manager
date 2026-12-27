using Varia.Proof.Shared;
using Varia.Proof.Words;

namespace Samples;

public sealed class FirstWords : ISample
{
    public string Run(string input) => $"{Greeting.For(input)} ({typeof(Greeting).Assembly.GetName().Version})";
}
