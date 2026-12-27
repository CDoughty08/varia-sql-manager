using System.Threading.Tasks;
using Varia.Proof.DebugLines;

namespace Samples;

/// <summary>Builds on Prices, and has a wait inside.</summary>
public sealed class Order : IStep
{
    public async Task<string> RunAsync(string input)
    {
        string[] parts = input.Split(' ');
        string product = parts[0];
        int count = int.Parse(parts[1]);
        int price = Prices.Of(product, count); // stop: before the wait
        await Task.Delay(50); // the wait
        string line = $"{count} {product}: {price}"; // stop: after the wait
        return line; // stop: at the end
    }
}
