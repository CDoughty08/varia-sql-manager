using System;
using System.Threading;

namespace Varia.TestLibrary;

/// <summary>Stands for a library that Varia did not compile, so its loops have no check.</summary>
public static class Library
{
    public static void Spin() { while (true) { } }
    public static void Sleep() => Thread.Sleep(Timeout.Infinite);

    /// <summary>As a library that was made for a program of its own. It says that all is well.</summary>
    public static void End() => Environment.Exit(0);

    /// <summary>As a library that handles messages or tries again: whatever the call throws, it calls again.</summary>
    public static void CallForEver(Action call, int pause)
    {
        while (true)
        {
            try { call(); } catch (Exception) { }
            if (pause > 0) Thread.Sleep(pause);
        }
    }
}
