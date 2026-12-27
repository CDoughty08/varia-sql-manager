using System.Threading;

namespace Varia.TestLibrary;

/// <summary>Stands for a library that Varia did not compile, so its loops have no check.</summary>
public static class Library
{
    public static void Spin() { while (true) { } }
    public static void Sleep() => Thread.Sleep(Timeout.Infinite);
}
