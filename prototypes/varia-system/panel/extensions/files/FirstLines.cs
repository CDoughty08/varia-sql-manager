namespace Files;

/// <summary>The first lines of a file as bytes, because a wrong encoding must not hide where a line ends.</summary>
internal sealed record FirstLines(IReadOnlyList<byte[]> Lines, bool More)
{
    public const int MostLines = 200;
    private const int MostBytes = 1024 * 1024;

    public static async Task<FirstLines> Read(string folder, string path, CancellationToken stop)
    {
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(folder)) + Path.DirectorySeparatorChar;
        var file = Path.GetFullPath(path, root);
        if (!file.StartsWith(root, OperatingSystem.IsLinux() ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException($"{path} is not in the folder of the connection.");
        if (!File.Exists(file)) throw new InvalidOperationException($"There is no file {path} in the folder of the connection.");
        await using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var bytes = new byte[MostBytes];
        var length = await stream.ReadAtLeastAsync(bytes, MostBytes, throwOnEndOfStream: false, stop);
        var ended = length < MostBytes || stream.ReadByte() < 0;
        // CRLF, LF and CR may be mixed.
        var lines = new List<byte[]>();
        var from = bytes.AsSpan(0, length).StartsWith([(byte)0xEF, (byte)0xBB, (byte)0xBF]) ? 3 : 0;
        while (from < length && lines.Count < MostLines)
        {
            var end = bytes.AsSpan(from, length - from).IndexOfAny((byte)'\r', (byte)'\n');
            // The last line is cut off if the file goes on, unless it is the only one.
            if (end < 0 && !ended && lines.Count > 0) return new(lines, true);
            if (end < 0 && !ended) throw new InvalidOperationException("The first line is longer than 1 MB.");
            var to = end < 0 ? length : from + end;
            lines.Add(bytes[from..to]);
            from = to + (to + 1 < length && bytes[to] == '\r' && bytes[to + 1] == '\n' ? 2 : 1);
        }
        return new(lines, from < length || !ended);
    }
}
