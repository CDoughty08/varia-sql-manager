namespace Varia.Backend.Search;

/// <summary>
/// SQLite's native library (<c>e_sqlite3</c>, from SQLitePCLRaw's bundle), set up once at backend start, before any store opens.
/// A library that fails to load is a value, never a crash: the backend runs without a saved index, and <c>system.health</c>
/// reports no SQLite version, which the packaged and backend smoke tests refuse.
/// </summary>
internal static class IndexDbNative
{
    private static readonly Lazy<string?> version = new(Load, LazyThreadSafetyMode.ExecutionAndPublication);

    /// <summary>Starts loading the library off the caller's thread (Program.cs calls it as the backend starts).</summary>
    public static void Start() => _ = Task.Run(() => version.Value);

    /// <summary>True once the library loaded and answered; waits for <see cref="Start"/>'s load if it is still running.</summary>
    public static bool Ready => version.Value is not null;

    /// <summary><c>sqlite3_libversion()</c> from a native call (so the published layout's library really loaded), or null.</summary>
    public static string? Version => version.Value;

    private static string? Load()
    {
        try
        {
            SQLitePCL.Batteries_V2.Init();
            var text = SQLitePCL.raw.sqlite3_libversion().utf8_to_string();
            return text is { Length: > 0 and <= 64 } ? text : null;
        }
        // Any failure to load is a store-less backend, never a health error: the Lazy would cache an exception that escaped.
        catch (Exception error) when (error is not OutOfMemoryException)
        {
            return null;
        }
    }
}
