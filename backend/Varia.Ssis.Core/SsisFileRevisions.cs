using System.Security.Cryptography;
using System.Text;

namespace Varia.Ssis.Core;

/// <summary>
/// Tracks package and connection manager versions an open editor can safely save over. Every atomic write links
/// the hash it replaced to the hash it wrote. An outside change or a Varia edit that invalidates an older snapshot
/// breaks the chain. Holds hashes, never content.
/// </summary>
public static class SsisFileRevisions
{
    public const int Sha256HexChars = 64;
    /// <summary>More saves of one file than a session makes: an open data flow keeps the version from its own last load or save.</summary>
    internal const int MaxHashesPerFile = 4096;
    private const int MaxFiles = 1024;

    private static readonly Lock Gate = new();
    private static readonly Dictionary<string, List<string>> OwnWrites = new(
        OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);

    /// <summary>The lowercase SHA-256 of the file's bytes, or null when there is no such file.</summary>
    public static string? HashFile(string path)
    {
        try
        {
            using var stream = SsisAtomicFile.OpenReadShared(path, options: FileOptions.SequentialScan);
            return Convert.ToHexStringLower(SHA256.HashData(stream));
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }
    }

    /// <summary>The hash <see cref="HashFile"/> gives once <paramref name="content"/> has been written as UTF-8.</summary>
    public static string HashText(string content) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(content)));

    /// <summary>Whether <paramref name="current"/> is <paramref name="known"/>, or Varia's own latest write on top of it.</summary>
    public static bool IsOwnRevision(string path, string known, string current)
    {
        if (string.Equals(known, current, StringComparison.OrdinalIgnoreCase)) return true;
        lock (Gate)
        {
            return OwnWrites.TryGetValue(Path.GetFullPath(path), out var chain)
                && string.Equals(chain[^1], current, StringComparison.OrdinalIgnoreCase)
                && chain.Contains(known, StringComparer.OrdinalIgnoreCase);
        }
    }

    internal static bool Tracks(string path) =>
        path.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase) || path.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase);

    /// <summary>After rebinding a connection, an older Data Flow snapshot could restore the obsolete bindings.</summary>
    public static void RequireReload(string path)
    {
        lock (Gate) OwnWrites.Remove(Path.GetFullPath(path));
    }

    internal static void RecordWrite(string path, string? replaced, string written)
    {
        lock (Gate)
        {
            var key = Path.GetFullPath(path);
            if (!OwnWrites.TryGetValue(key, out var chain))
            {
                // Forgetting old files costs at most one extra question.
                if (OwnWrites.Count >= MaxFiles) OwnWrites.Clear();
                OwnWrites[key] = chain = [];
            }
            if (chain.Count == 0 || chain[^1] != replaced)
            {
                chain.Clear();
                if (replaced is not null) chain.Add(replaced);
            }
            if (chain.Count == 0 || chain[^1] != written) chain.Add(written);
            if (chain.Count > MaxHashesPerFile) chain.RemoveAt(0);
        }
    }
}
