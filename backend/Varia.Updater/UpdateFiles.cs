using System.IO.Compression;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;

namespace Varia.Updater;

/// <summary>
/// The file work of a staged update (docs/updates.md). Stage unpacks a release beside the installation while Varia
/// runs: <c>&lt;root&gt;/app</c>, then <c>staged.json</c> once it is whole. Swap, after Varia has closed, moves the
/// installation to <c>&lt;root&gt;/old</c> and the staged folder into its place, or puts the installation back.
/// </summary>
public static class UpdateFiles
{
    /// <summary>Bounds on what an archive may unpack to; the manifest already bounds the archive itself (1 GiB).</summary>
    public const long MaxUnpackedBytes = 8L << 30;
    public const int MaxEntries = 200_000;

    public static string AppDir(string root) => Path.Combine(root, "app");
    public static string OldDir(string root) => Path.Combine(root, "old");
    public static string StagedMarker(string root) => Path.Combine(root, "staged.json");
    public static string FailedMarker(string root) => Path.Combine(root, "failed.json");
    public static string Journal(string root) => Path.Combine(root, "swap.json");

    /// <summary>What a swap is doing, written before its first rename so that one cut short can be finished.</summary>
    public sealed record SwapJournal(string InstallDir, string Exe, string Version, string? From, int Attempts = 0);
    /// <summary>Tidied: both renames had been done, and only the old version was left to remove.</summary>
    public enum Recovery { Nothing, Completed, Tidied, RolledBack }
    /// <summary>Another stage is still unpacking into this staging folder.</summary>
    public sealed class StageBusyException() : IOException("Another stage is running.");
    /// <summary>The staging folder exists and is not this user's alone.</summary>
    public sealed class ForeignRootException() : UnauthorizedAccessException("The staging folder is not this user's alone.");

    /// <summary>
    /// Whether <paramref name="root"/> is the one folder main stages in for this installation: beside it, on its
    /// volume, named after it (<c>.&lt;name&gt;.update</c>). An installation at a drive's root has none.
    /// </summary>
    public static bool IsStagingRoot(string root, string installDir) =>
        StagingRootFor(installDir) is { } own && string.Equals(Path.TrimEndingDirectorySeparator(Path.GetFullPath(root)), own, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);

    /// <summary>The staging folder of the installation in <paramref name="installDir"/> (src/main/update-install.ts names it the same way), or null at a drive's root.</summary>
    public static string? StagingRootFor(string installDir)
    {
        var install = Path.TrimEndingDirectorySeparator(Path.GetFullPath(installDir));
        var parent = Path.GetDirectoryName(install);
        var name = Path.GetFileName(install);
        return string.IsNullOrEmpty(parent) || string.IsNullOrEmpty(name) ? null : Path.Combine(parent, $".{name}.update");
    }

    /// <summary>
    /// Removes an installation's staging folder with everything in it, for the uninstaller. One that is not this
    /// user's alone is left where it is (false): what is in it is somebody else's, and may be a link to elsewhere.
    /// </summary>
    public static bool RemoveStaging(string installDir, int attempts = 5, Action<TimeSpan>? wait = null)
    {
        if (StagingRootFor(installDir) is not { } root || !Directory.Exists(root)) return true;
        if (!IsOwnRoot(root)) return false;
        // The marker first, as everywhere: a folder that could only partly be removed is then not a staged release.
        Remove(StagedMarker(root));
        return DeleteTree(root, attempts, wait);
    }

    /// <summary>
    /// Removes only the staged release and helper copy inside an owned staging root, keeping failure records, logs,
    /// and a swap journal. Returns false without touching anything if the folder is not this user's alone.
    /// </summary>
    public static bool ClearStaged(string root, int attempts = 3, Action<TimeSpan>? wait = null)
    {
        if (!Directory.Exists(root)) return true;
        if (!IsOwnRoot(root)) return false;
        Remove(StagedMarker(root));
        DeleteTree(AppDir(root), attempts, wait);
        DeleteTree(Path.Combine(root, "app.tmp"), attempts, wait);
        DeleteTree(OldDir(root), attempts, wait);
        Remove(Path.Combine(root, "Varia.Updater.exe"));
        return true;
    }

    /// <summary>
    /// Removes the helper's failure marker inside an owned staging root. Returns false without touching anything if
    /// the folder is not this user's alone.
    /// </summary>
    public static bool ClearFailed(string root)
    {
        if (!Directory.Exists(root)) return true;
        if (!IsOwnRoot(root)) return false;
        Remove(FailedMarker(root));
        return true;
    }

    /// <summary>
    /// Whether the owned staging folder holds a real (non-reparse-point) staged application executable.
    /// </summary>
    public static bool HasOwnApp(string root, string exe)
    {
        if (!IsOwnRoot(root)) return false;
        try
        {
            var app = new DirectoryInfo(AppDir(root));
            if (!app.Exists || app.Attributes.HasFlag(FileAttributes.ReparsePoint)) return false;
            var target = new FileInfo(Path.Combine(app.FullName, exe));
            return target.Exists && !target.Attributes.HasFlag(FileAttributes.ReparsePoint);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return false; }
    }

    /// <summary>
    /// Copies <paramref name="sourceHelper"/> into an owned staging folder atomically so the swap helper can run
    /// outside the installation without a TOCTOU window in an unowned or symlinked directory.
    /// </summary>
    public static string PrepareSwapHelper(string root, string sourceHelper)
    {
        if (!IsOwnRoot(root)) throw new ForeignRootException();
        var destination = Path.Combine(root, "Varia.Updater.exe");
        var temp = Path.Combine(root, $".Varia.Updater-{Guid.NewGuid():N}.tmp");
        try
        {
            File.Copy(sourceHelper, temp, overwrite: false);
            File.Move(temp, destination, overwrite: true);
            return destination;
        }
        catch
        {
            Remove(temp);
            throw;
        }
    }

    /// <summary>
    /// Makes the staging folder for this user alone, or accepts one that already is (<see cref="IsOwnRoot"/>). Its
    /// name can be guessed, and beside a custom installation other people may be able to make folders: one that
    /// somebody else made first, or made a link, is refused, and the release installs with Setup instead.
    /// </summary>
    public static void PrepareRoot(string root)
    {
        if (OperatingSystem.IsWindows()) PrepareOwnRoot(root);
        else Directory.CreateDirectory(root);
    }

    /// <summary>
    /// Whether the staging folder is one <see cref="PrepareRoot"/> made: a real folder, owned by this user, whose
    /// access rules are its own (not inherited from a parent others may write to). Only such a folder's markers and
    /// staged release are believed, and only there does the helper write, rename or delete.
    /// </summary>
    public static bool IsOwnRoot(string root) => OperatingSystem.IsWindows() ? IsOwnRootOnWindows(root) : Directory.Exists(root);

    [SupportedOSPlatform("windows")]
    private static void PrepareOwnRoot(string root)
    {
        var folder = new DirectoryInfo(root);
        if (!folder.Exists)
        {
            using var identity = WindowsIdentity.GetCurrent();
            var security = new DirectorySecurity();
            // Protected: nothing is inherited from the parent. What is made inside inherits these three.
            security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
            foreach (var who in new[] { identity.User!, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null) })
                security.AddAccessRule(new FileSystemAccessRule(who, FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            folder.Create(security);
        }
        // Also when it was just made: somebody may have made it in between.
        if (!IsOwnRootOnWindows(root)) throw new ForeignRootException();
    }

    [SupportedOSPlatform("windows")]
    private static bool IsOwnRootOnWindows(string root)
    {
        try
        {
            var folder = new DirectoryInfo(root);
            if (!folder.Exists || folder.Attributes.HasFlag(FileAttributes.ReparsePoint)) return false;
            var security = folder.GetAccessControl(AccessControlSections.Owner | AccessControlSections.Access);
            using var identity = WindowsIdentity.GetCurrent();
            // What this user makes is owned by the user, or (elevated) by the token's owner, the Administrators group.
            if (identity.User is null || security.GetOwner(typeof(SecurityIdentifier)) is not SecurityIdentifier owner || (owner != identity.User && owner != identity.Owner)) return false;
            if (!security.AreAccessRulesProtected) return false;
            var localSystem = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
            var administrators = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
            var rules = security.GetAccessRules(includeExplicit: true, includeInherited: true, typeof(SecurityIdentifier));
            var hasAllow = false;
            foreach (AuthorizationRule entry in rules)
            {
                if (entry is not FileSystemAccessRule rule || rule.IsInherited) return false;
                if (rule.AccessControlType != AccessControlType.Allow) continue;
                if (rule.IdentityReference is not SecurityIdentifier sid) return false;
                if (sid != identity.User && (identity.Owner is null || sid != identity.Owner) && sid != localSystem && sid != administrators) return false;
                hasAllow = true;
            }
            return hasAllow;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or InvalidOperationException or System.Security.SecurityException) { return false; }
    }

    /// <summary>Whether <c>staged.json</c> names this release and its application is in place (with no reparse points).</summary>
    public static bool IsStaged(string root, string exe, string version, string sha512)
    {
        try
        {
            var marker = StagedMarker(root);
            var markerInfo = new FileInfo(marker);
            if (!markerInfo.Exists || markerInfo.Attributes.HasFlag(FileAttributes.ReparsePoint) || markerInfo.Length > 8192) return false;
            using var document = JsonDocument.Parse(File.ReadAllBytes(marker));
            bool Is(string name, string expected) => document.RootElement.ValueKind == JsonValueKind.Object && document.RootElement.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String && value.GetString() == expected;
            if (!Is("version", version) || !Is("sha512", sha512)) return false;
            var app = new DirectoryInfo(AppDir(root));
            if (!app.Exists || app.Attributes.HasFlag(FileAttributes.ReparsePoint)) return false;
            var target = new FileInfo(Path.Combine(app.FullName, exe));
            return target.Exists && !target.Attributes.HasFlag(FileAttributes.ReparsePoint);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException) { return false; }
    }

    /// <summary>
    /// Checks the archive against its SHA-512 once more, with the file held so that it cannot change in between, and
    /// unpacks it. What Setup adds to an installation and the archive does not carry (its uninstaller, the elevation
    /// helper) comes from the installation. Nothing is unpacked over what an earlier stage left and could not remove.
    /// </summary>
    public static void Stage(string archive, string sha512, string root, string installDir, string exe, string version)
    {
        PrepareRoot(root);
        // One stage at a time: a helper Varia left unpacking when it was ended is not unpacked over, nor deleted under.
        FileStream busy;
        try { busy = new FileStream(Path.Combine(root, "stage.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, 1, FileOptions.DeleteOnClose); }
        catch (IOException) { throw new StageBusyException(); }
        using var held = busy;
        var app = AppDir(root);
        var temp = Path.Combine(root, "app.tmp");
        File.Delete(StagedMarker(root));
        if (!DeleteTree(app) || !DeleteTree(temp)) throw new IOException("An earlier staged release is in use.");
        try
        {
            using (var stream = new FileStream(archive, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                var hash = SHA512.HashData(stream);
                if (!CryptographicOperations.FixedTimeEquals(hash, Convert.FromBase64String(sha512))) throw new InvalidDataException("The archive does not match its checksum.");
                stream.Position = 0;
                Unpack(stream, temp);
            }
            if (!File.Exists(Path.Combine(temp, exe))) throw new InvalidDataException("The archive does not hold the application.");
            foreach (var name in new[] { $"Uninstall {exe}", "uninstallerIcon.ico", Path.Combine("resources", "elevate.exe") })
            {
                var source = Path.Combine(installDir, name);
                var target = Path.Combine(temp, name);
                if (!File.Exists(source) || !Directory.Exists(Path.GetDirectoryName(target))) continue;
                File.Copy(source, target, overwrite: true);
            }
            Directory.Move(temp, app);
            WriteMarker(StagedMarker(root), version, sha512);
        }
        catch
        {
            DeleteTree(temp);
            DeleteTree(app);
            throw;
        }
    }

    /// <summary>Unpacks every entry under <paramref name="destination"/>, refusing one that would land outside it or over another, and an archive past the bounds.</summary>
    public static void Unpack(Stream archive, string destination, long maxBytes = MaxUnpackedBytes, int maxEntries = MaxEntries)
    {
        var rootPath = Path.TrimEndingDirectorySeparator(Path.GetFullPath(destination));
        var prefix = rootPath + Path.DirectorySeparatorChar;
        Directory.CreateDirectory(rootPath);
        using var zip = new ZipArchive(archive, ZipArchiveMode.Read, leaveOpen: true);
        if (zip.Entries.Count > maxEntries) throw new InvalidDataException("The archive holds too many files.");
        long total = 0;
        var buffer = new byte[1 << 16];
        foreach (var entry in zip.Entries)
        {
            var target = Path.GetFullPath(Path.Combine(rootPath, entry.FullName));
            if (!target.StartsWith(prefix, StringComparison.Ordinal)) throw new InvalidDataException("The archive names a file outside its folder.");
            if (entry.FullName.EndsWith('/') || entry.FullName.EndsWith('\\'))
            {
                Directory.CreateDirectory(target);
                continue;
            }
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            using var input = entry.Open();
            using var output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            // Counted as it is written: an entry's declared length is the archive's word, not a bound.
            for (int read; (read = input.Read(buffer)) > 0;)
            {
                total += read;
                if (total > maxBytes) throw new InvalidDataException("The archive unpacks to too much.");
                output.Write(buffer, 0, read);
            }
        }
    }

    /// <summary>
    /// Moves the installation aside and the staged release into its place. A folder with a file still in use cannot be
    /// renamed, so the first move is tried again until <paramref name="patience"/> is spent (asking
    /// <paramref name="stragglers"/> to end what holds it, once, half way). The second move, and the move back when
    /// it fails, are each tried for a quarter as long. Throws with the installation as it was, unless the move back
    /// failed too: then there is no installation, which the caller sees and leaves to the journal. A swap that goes
    /// through removes an earlier one's failure marker.
    /// </summary>
    public static void Swap(string root, string installDir, string exe, TimeSpan patience, Action? stragglers = null, Action<TimeSpan>? wait = null, Func<long>? milliseconds = null)
    {
        milliseconds ??= () => Environment.TickCount64;
        var app = AppDir(root);
        var old = OldDir(root);
        if (!File.Exists(Path.Combine(app, exe))) throw new InvalidDataException("No staged release.");
        // Waiting would not help: the installation cannot be moved onto what an earlier swap left.
        if (!DeleteTree(old)) throw new IOException("The version an earlier update replaced is still in use.");
        var started = milliseconds();
        var asked = false;
        for (;;)
        {
            try { Directory.Move(installDir, old); break; }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                var spent = TimeSpan.FromMilliseconds(milliseconds() - started);
                if (spent >= patience) throw;
                if (!asked && spent >= patience / 2) { asked = true; stragglers?.Invoke(); }
                (wait ?? Thread.Sleep)(TimeSpan.FromMilliseconds(200));
            }
        }
        try { Move(app, installDir, patience / 4, wait, milliseconds); }
        catch
        {
            Move(old, installDir, patience / 4, wait, milliseconds);
            throw;
        }
        Remove(StagedMarker(root));
        Remove(FailedMarker(root));
    }

    /// <summary>A rename, tried again while a file in the folder is in use (a scanner reading what was just written).</summary>
    private static void Move(string from, string to, TimeSpan patience, Action<TimeSpan>? wait, Func<long>? milliseconds)
    {
        milliseconds ??= () => Environment.TickCount64;
        var started = milliseconds();
        for (;;)
        {
            try { Directory.Move(from, to); return; }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                if (TimeSpan.FromMilliseconds(milliseconds() - started) >= patience) throw;
                (wait ?? Thread.Sleep)(TimeSpan.FromMilliseconds(200));
            }
        }
    }

    /// <summary>Tidying that must not turn a finished swap into a failed one.</summary>
    private static void Remove(string file)
    {
        try { File.Delete(file); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>
    /// Finishes a swap that was cut short (the power went, the helper was ended), from where the folders are: with the
    /// installation moved aside, the staged release goes into its place, or the old version goes back when the staged
    /// one is not whole; with both renames done, only the tidying is left. Anything else was never started.
    /// </summary>
    public static Recovery Recover(string root, string installDir, string exe, TimeSpan patience = default, Action<TimeSpan>? wait = null, Func<long>? milliseconds = null)
    {
        var app = AppDir(root);
        var old = OldDir(root);
        // A folder of the installation's name without its executable is not the installation: something made it after
        // the installation was moved aside. Empty, it is removed; holding anything, it is left for Setup to repair.
        if (Directory.Exists(installDir) && !File.Exists(Path.Combine(installDir, exe)) && (Directory.Exists(old) || Directory.Exists(app)))
        {
            try { Directory.Delete(installDir, recursive: false); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { return Recovery.Nothing; }
        }
        if (Directory.Exists(installDir))
        {
            if (!Directory.Exists(old) || Directory.Exists(app)) return Recovery.Nothing;
            // Whether the installation is the staged release or one installed since is not known: only the markers go.
            Remove(StagedMarker(root));
            return Recovery.Tidied;
        }
        else if (File.Exists(Path.Combine(app, exe))) Move(app, installDir, patience, wait, milliseconds);
        else if (Directory.Exists(old))
        {
            Move(old, installDir, patience, wait, milliseconds);
            DeleteTree(app);
            Remove(StagedMarker(root));
            return Recovery.RolledBack;
        }
        else return Recovery.Nothing;
        Remove(StagedMarker(root));
        Remove(FailedMarker(root));
        return Recovery.Completed;
    }

    public static void WriteJournal(string root, SwapJournal journal)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            writer.WriteStartObject();
            writer.WriteString("installDir", journal.InstallDir);
            writer.WriteString("exe", journal.Exe);
            writer.WriteString("version", journal.Version);
            if (journal.From is not null) writer.WriteString("from", journal.From);
            if (journal.Attempts > 0) writer.WriteNumber("attempts", journal.Attempts);
            writer.WriteEndObject();
        }
        // On the disk before the first rename: the journal is there for a power failure, which a write still in the
        // system's cache would not survive.
        var path = Journal(root);
        using (var file = new FileStream(path + ".tmp", FileMode.Create, FileAccess.Write, FileShare.None))
        {
            file.Write(stream.ToArray());
            file.Flush(flushToDisk: true);
        }
        File.Move(path + ".tmp", path, overwrite: true);
    }

    /// <summary>The journal a swap left, or null when there is none or it is not one.</summary>
    public static SwapJournal? ReadJournal(string root)
    {
        var path = Journal(root);
        try
        {
            if (!File.Exists(path) || new FileInfo(path).Length > 8192) return null;
            using var document = JsonDocument.Parse(File.ReadAllBytes(path));
            string? Text(string name) => document.RootElement.ValueKind == JsonValueKind.Object && document.RootElement.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
            var attempts = document.RootElement.ValueKind == JsonValueKind.Object && document.RootElement.TryGetProperty("attempts", out var count) && count.TryGetInt32(out var number) && number > 0 ? number : 0;
            return Text("installDir") is { Length: > 0 } installDir && Text("exe") is { Length: > 0 } exe && Text("version") is { Length: > 0 } version ? new SwapJournal(installDir, exe, version, Text("from"), attempts) : null;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException) { return null; }
    }

    public static void WriteMarker(string path, string version, string? sha512 = null)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            writer.WriteStartObject();
            writer.WriteString("version", version);
            if (sha512 is not null) writer.WriteString("sha512", sha512);
            writer.WriteEndObject();
        }
        // Written whole or not at all: main reads it to decide that a release is staged.
        var temp = path + ".tmp";
        File.WriteAllBytes(temp, stream.ToArray());
        File.Move(temp, path, overwrite: true);
    }

    /// <summary>Removes a folder and what it holds; a file still in use is tried a few times, then left.</summary>
    public static bool DeleteTree(string path, int attempts = 1, Action<TimeSpan>? wait = null)
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                if (Directory.Exists(path))
                {
                    var info = new DirectoryInfo(path);
                    Directory.Delete(path, recursive: !info.Attributes.HasFlag(FileAttributes.ReparsePoint));
                }
                return true;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                if (attempt >= attempts) return false;
                (wait ?? Thread.Sleep)(TimeSpan.FromMilliseconds(500));
            }
        }
    }

    /// <summary>One line per step in <c>&lt;root&gt;/update.log</c> (kept small), for when an update did not take.</summary>
    public static void Log(string root, string line)
    {
        try
        {
            var path = Path.Combine(root, "update.log");
            if (File.Exists(path) && new FileInfo(path).Length > 64 * 1024) File.Delete(path);
            File.AppendAllText(path, $"{DateTime.UtcNow:O} {line}{Environment.NewLine}", Encoding.UTF8);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }
}
