using System.Globalization;
using System.Text.RegularExpressions;

namespace Varia.Backend.Search;

/// <summary>
/// The store's files in the <c>SearchIndex</c> folder: <c>index-&lt;n&gt;.db</c> with its <c>-wal</c>, <c>-shm</c> and <c>-journal</c>
/// sidecars, and <c>store.lock</c>. The store only ever opens the highest n, and a new file takes 1 more than the highest n
/// among every database and sidecar, so a <c>-wal</c> left behind when a delete was refused never sits beside a new database.
/// Every file is link-checked before it is opened or deleted, and on Unix a new database is the user's alone (0600) before
/// SQLite opens it, since SQLite creates files under the umask and its <c>-wal</c> and <c>-shm</c> copy the database's mode.
/// </summary>
internal static partial class IndexDbFiles
{
    public const string Prefix = "index-";
    public const string Extension = ".db";
    public static readonly string[] Sidecars = ["-wal", "-shm", "-journal"];
    /// <summary>The highest n the store numbers (nine digits, far beyond any number of Clears).</summary>
    public const int MaxNumber = 999_999_999;

    [GeneratedRegex(@"^index-(0|[1-9][0-9]{0,8})\.db(-wal|-shm|-journal)?$", RegexOptions.CultureInvariant)]
    private static partial Regex Pattern();

    /// <summary>The file's number and whether it is the database itself, or false for any other name.</summary>
    public static bool TryParse(string name, out int number, out bool database)
    {
        number = 0;
        database = false;
        var match = Pattern().Match(name);
        if (!match.Success || !int.TryParse(match.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out number)) return false;
        database = match.Groups[2].Length == 0;
        return true;
    }

    public static string Database(int number) => Prefix + number.ToString(CultureInfo.InvariantCulture) + Extension;

    /// <summary>The database and its sidecars, in the order a delete takes them (sidecars after the database, as SQLite's own close does).</summary>
    public static IEnumerable<string> Family(int number)
    {
        var database = Database(number);
        yield return database;
        foreach (var sidecar in Sidecars) yield return database + sidecar;
    }

    /// <summary>What the folder holds: the highest number of any store file, and whether that number's database exists.</summary>
    public readonly record struct Survey(int Highest, bool HighestHasDatabase, int[] Numbers)
    {
        /// <summary>The number to open: the highest, when its database exists, or a new one past every file otherwise.</summary>
        public (int Number, bool New) Choose() => Numbers.Length == 0 ? (0, true) : HighestHasDatabase ? (Highest, false) : (Highest + 1, true);
    }

    public static Survey Scan(string folder)
    {
        var numbers = new SortedSet<int>();
        var databases = new HashSet<int>();
        foreach (var path in Directory.EnumerateFiles(folder, Prefix + "*", Listing))
        {
            if (!TryParse(Path.GetFileName(path), out var number, out var database)) continue;
            numbers.Add(number);
            if (database) databases.Add(number);
        }
        if (numbers.Count == 0) return new(-1, false, []);
        var highest = numbers.Max;
        return new(highest, databases.Contains(highest), [.. numbers]);
    }

    private static readonly EnumerationOptions Listing = new() { AttributesToSkip = 0, IgnoreInaccessible = true, RecurseSubdirectories = false, MatchType = MatchType.Simple };

    /// <summary>
    /// True when <paramref name="path"/> does not exist or is a regular file: never a link, a reparse point, a directory or a
    /// device, as the sweep's own check (<c>IndexStore.Regular</c>). The store refuses to open any of its files that is not.
    /// </summary>
    public static bool Plain(string path)
    {
        try
        {
            var info = new FileInfo(path);
            if (!info.Exists) return !Directory.Exists(path) && info.LinkTarget is null && !Dangling(path);
            if ((info.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory | FileAttributes.Device)) != 0 || info.LinkTarget is not null) return false;
            return true;
        }
        catch (Exception error) when (IsIo(error)) { return false; }
    }

    // A link whose target is gone reports Exists = false; its own entry still shows in the listing.
    private static bool Dangling(string path)
    {
        try { return File.ResolveLinkTarget(path, returnFinalTarget: false) is not null; }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException) { return false; }
        catch (Exception error) when (IsIo(error)) { return true; }
    }

    /// <summary>The database and every sidecar of <paramref name="number"/> are plain or absent.</summary>
    public static bool FamilyPlain(string folder, int number) => Family(number).All(name => Plain(Path.Combine(folder, name)));

    /// <summary>Makes an empty database file, the user's alone on Unix, so SQLite opens it (a zero-length file is a new database) rather than creating one.</summary>
    public static bool CreateEmpty(string path)
    {
        try
        {
            var create = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None, BufferSize = 0 };
            if (!OperatingSystem.IsWindows()) create.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            using (new FileStream(path, create)) { }
            return true;
        }
        catch (Exception error) when (IsIo(error)) { return false; }
    }

    /// <summary>Deletes every store file numbered below <paramref name="current"/>, each link-checked first; how many it could not delete.</summary>
    public static int DeleteBelow(string folder, int current, Action<string>? delete = null)
    {
        var failed = 0;
        foreach (var number in Scan(folder).Numbers.Where(number => number < current))
            failed += DeleteFamily(folder, number, delete);
        return failed;
    }

    /// <summary>Deletes a database and its sidecars, each link-checked first; how many it could not delete. Stops at a database it can't delete.</summary>
    public static int DeleteFamily(string folder, int number, Action<string>? delete = null)
    {
        var failed = 0;
        foreach (var name in Family(number))
        {
            var path = Path.Combine(folder, name);
            try
            {
                if (!File.Exists(path) && !Dangling(path)) continue;
                // A link is removed as a link, never followed: File.Delete on a link deletes the link itself.
                (delete ?? File.Delete)(path);
            }
            catch (Exception error) when (IsIo(error))
            {
                failed++;
                // A database that stays keeps its -wal: its committed frames are part of it, and the next open recovers them.
                if (name == Database(number)) return failed;
            }
        }
        return failed;
    }

    /// <summary>The damaged copy: one file kept for diagnosis, outside the <c>index-&lt;n&gt;.db</c> pattern so nothing opens it.</summary>
    public const string Damaged = "damaged-index.db";
    private static readonly string[] DamagedFamily = [Damaged, Damaged + "-wal", Damaged + "-shm", Damaged + "-journal"];

    /// <summary>Whether <paramref name="name"/> is the damaged database copy or one of its sidecars.</summary>
    public static bool IsDamagedFile(string name, out bool database)
    {
        if (string.Equals(name, Damaged, StringComparison.Ordinal)) { database = true; return true; }
        database = false;
        return name is Damaged + "-wal" or Damaged + "-shm" or Damaged + "-journal";
    }

    /// <summary>Whether <paramref name="name"/> is a legacy development <c>.vidx</c>, temp, or <c>RF*.TMP</c> file.</summary>
    public static bool IsLegacyFile(string name) =>
        LegacyUnit().IsMatch(name) || LegacyTemporary().IsMatch(name) || ReplaceTemporary().IsMatch(name);

    /// <summary>Deletes the damaged copy and its sidecars, each link-checked; how many it could not delete.</summary>
    public static int DeleteDamaged(string folder, Action<string>? delete = null)
    {
        var failed = 0;
        foreach (var name in DamagedFamily)
        {
            var path = Path.Combine(folder, name);
            try
            {
                if (!File.Exists(path) && !Dangling(path)) continue;
                (delete ?? File.Delete)(path);
            }
            catch (Exception error) when (IsIo(error)) { failed++; }
        }
        return failed;
    }

    /// <summary>
    /// Moves a damaged database and its <c>-wal</c> and <c>-shm</c> aside as the damaged copy, replacing an earlier one (whose
    /// sidecars go first, so no old <c>-wal</c> sits beside the new copy). Every connection must be closed. A file that can't be
    /// moved stays under its number, and is deleted with it; true when the database was moved.
    /// </summary>
    public static bool MoveDamaged(string folder, int number)
    {
        if (DeleteDamaged(folder) > 0 || !FamilyPlain(folder, number)) return false;
        var database = Database(number);
        try
        {
            if (!File.Exists(Path.Combine(folder, database))) return false;
            File.Move(Path.Combine(folder, database), Path.Combine(folder, Damaged));
        }
        catch (Exception error) when (IsIo(error)) { return false; }
        foreach (var sidecar in new[] { "-wal", "-shm" })
        {
            try
            {
                var from = Path.Combine(folder, database + sidecar);
                if (File.Exists(from)) File.Move(from, Path.Combine(folder, Damaged + sidecar));
            }
            catch (Exception error) when (IsIo(error)) { /* Deleted with the number's family. */ }
        }
        return true;
    }

    /// <summary>Development builds' files from before the store (<c>.vidx</c> units and their temporary files, <c>RF*.TMP</c> left
    /// by <c>File.Replace</c>), deleted once when a store first opens; each a regular file directly in the folder.</summary>
    public static int DeleteLegacy(string folder)
    {
        var deleted = 0;
        foreach (var path in Directory.EnumerateFiles(folder, "*", Listing))
        {
            var name = Path.GetFileName(path);
            if (!LegacyUnit().IsMatch(name) && !LegacyTemporary().IsMatch(name) && !ReplaceTemporary().IsMatch(name)) continue;
            if (!Plain(path)) continue;
            try
            {
                File.Delete(path);
                deleted++;
            }
            catch (Exception error) when (IsIo(error)) { }
        }
        return deleted;
    }

    [GeneratedRegex(@"^[0-9a-f]{32}-[0-9a-f]{32}\.vidx$", RegexOptions.CultureInvariant)]
    private static partial Regex LegacyUnit();
    [GeneratedRegex(@"^[0-9a-f]{32}-[0-9a-f]{32}\.vidx\.[0-9a-f]{16}\.tmp$", RegexOptions.CultureInvariant)]
    private static partial Regex LegacyTemporary();
    [GeneratedRegex(@"^RF[0-9A-Fa-f]{0,16}\.TMP$", RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex ReplaceTemporary();

    internal static bool IsIo(Exception error) =>
        error is IOException or UnauthorizedAccessException or NotSupportedException or ArgumentException or System.Security.SecurityException;
}
