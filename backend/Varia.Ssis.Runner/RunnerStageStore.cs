using System.Security.Cryptography;
using System.Text;

namespace Varia.Ssis.Runner;

/// <summary>
/// In-memory staged package/project snapshot store matching <c>Varia.SsisHost</c>'s <c>StageStore</c>:
/// strict 2 MiB chunk cap, 256 MiB total cap, constant-time SHA-256 verification, and immediate
/// <see cref="CryptographicOperations.ZeroMemory"/> cleanup on abort, commit-mismatch, or dispose.
/// </summary>
public sealed class RunnerStageStore : IDisposable
{
    public const int MaxChunkBytes = 2 * 1024 * 1024;
    public const long MaxStageBytes = 64L * 1024 * 1024;
    public const long MaxTotalBytes = 256L * 1024 * 1024;
    public const int MaxChunksPerStage = 512;
    public const int MaxConcurrentStages = 8;

    private sealed class StageEntry(string stageId, string kind, long totalBytes, int expectedChunks, string? targetBand)
    {
        public string StageId { get; } = stageId;
        public string Kind { get; } = kind;
        public long TotalBytes { get; } = totalBytes;
        public int ExpectedChunks { get; } = expectedChunks;
        public string? TargetBand { get; } = targetBand;
        public byte[]?[] Chunks { get; } = new byte[]?[expectedChunks];
        public int ReceivedChunks { get; set; }
        public long ReceivedBytes { get; set; }
        public bool Committed { get; set; }
        public byte[]? Assembled { get; set; }
        public string? Sha256Hex { get; set; }

        public void ZeroBuffers()
        {
            for (var i = 0; i < Chunks.Length; i++)
            {
                if (Chunks[i] is not null)
                {
                    RunnerSecureBuffer.Zero(Chunks[i]);
                    Chunks[i] = null;
                }
            }
            if (Assembled is not null)
            {
                RunnerSecureBuffer.Zero(Assembled);
                Assembled = null;
            }
        }
    }

    private readonly object _gate = new();
    private readonly Dictionary<string, StageEntry> _entries = new(StringComparer.Ordinal);
    private readonly long _maxTotalBytes;
    private long _reservedBytes;
    private bool _disposed;

    public RunnerStageStore(long maxTotalBytes = MaxTotalBytes)
    {
        _maxTotalBytes = maxTotalBytes;
    }

    public long ReservedBytes
    {
        get { lock (_gate) return _reservedBytes; }
    }

    public int Count
    {
        get { lock (_gate) return _entries.Count; }
    }

    public string Begin(string kind, long totalBytes, int expectedChunks, string? targetBand)
    {
        if (kind is not ("package" or "project"))
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Stage kind must be 'package' or 'project'.");
        var perStageCap = Math.Min(MaxStageBytes, _maxTotalBytes);
        if (totalBytes < 1 || totalBytes > perStageCap)
            throw new RunnerRequestException(RunnerErrorCodes.TooLarge, $"Staged snapshot exceeds the {perStageCap / (1024 * 1024)} MiB per-stage limit.");
        if (expectedChunks < 1 || expectedChunks > MaxChunksPerStage)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Expected chunk count is out of range.");
        if (totalBytes > (long)expectedChunks * MaxChunkBytes)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Total bytes cannot fit within the declared chunk count at 2 MiB per chunk.");
        if (targetBand is not null && targetBand is not ("15.0" or "16.0" or "17.0"))
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Unsupported SSIS target band.");

        lock (_gate)
        {
            if (_disposed)
                throw new RunnerRequestException(RunnerErrorCodes.BackendError, "The stage store has been disposed.");
            if (_entries.Count >= MaxConcurrentStages)
                throw new RunnerRequestException(RunnerErrorCodes.Busy, "Too many concurrent staged snapshots.");
            if (_reservedBytes + totalBytes > _maxTotalBytes)
                throw new RunnerRequestException(RunnerErrorCodes.TooLarge, "Total staged snapshot memory would exceed the 256 MiB limit.");

            var stageId = Guid.NewGuid().ToString("D");
            _entries[stageId] = new StageEntry(stageId, kind, totalBytes, expectedChunks, targetBand);
            _reservedBytes += totalBytes;
            return stageId;
        }
    }

    public (int ReceivedChunks, long ReceivedBytes) AddChunk(string stageId, int index, byte[] data)
    {
        if (data.Length < 1)
        {
            RunnerSecureBuffer.Zero(data);
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Stage chunk must not be empty.");
        }
        if (data.Length > MaxChunkBytes)
        {
            RunnerSecureBuffer.Zero(data);
            throw new RunnerRequestException(RunnerErrorCodes.TooLarge, "Stage chunk must be at most 2 MiB.");
        }

        lock (_gate)
        {
            if (_disposed || !_entries.TryGetValue(stageId, out var entry))
            {
                RunnerSecureBuffer.Zero(data);
                throw new RunnerRequestException(RunnerErrorCodes.NotFound, "The staged snapshot was not found.");
            }
            if (entry.Committed)
            {
                RunnerSecureBuffer.Zero(data);
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "The staged snapshot is already committed.");
            }
            if (index < 0 || index >= entry.ExpectedChunks)
            {
                RunnerSecureBuffer.Zero(data);
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Chunk index is out of range.");
            }
            if (entry.Chunks[index] is not null)
            {
                RunnerSecureBuffer.Zero(data);
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Chunk index was already uploaded.");
            }
            if (entry.ReceivedBytes + data.Length > entry.TotalBytes)
            {
                RunnerSecureBuffer.Zero(data);
                throw new RunnerRequestException(RunnerErrorCodes.TooLarge, "Uploaded chunk bytes exceed the declared total size.");
            }

            entry.Chunks[index] = data;
            entry.ReceivedChunks++;
            entry.ReceivedBytes += data.Length;
            return (entry.ReceivedChunks, entry.ReceivedBytes);
        }
    }

    public (long Bytes, string Sha256Hex) Commit(string stageId, string? expectedSha256)
    {
        if (expectedSha256 is not null && !IsHexSha256(expectedSha256))
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Expected SHA-256 digest must be 64 hexadecimal characters.");

        lock (_gate)
        {
            if (_disposed || !_entries.TryGetValue(stageId, out var entry))
                throw new RunnerRequestException(RunnerErrorCodes.NotFound, "The staged snapshot was not found.");
            if (entry.Committed)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "The staged snapshot is already committed.");
            if (entry.ReceivedChunks != entry.ExpectedChunks || entry.ReceivedBytes != entry.TotalBytes)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "All declared chunks and bytes must be uploaded before commit.");

            var assembled = new byte[entry.TotalBytes];
            var offset = 0;
            for (var i = 0; i < entry.ExpectedChunks; i++)
            {
                var chunk = entry.Chunks[i]!;
                Buffer.BlockCopy(chunk, 0, assembled, offset, chunk.Length);
                offset += chunk.Length;
                RunnerSecureBuffer.Zero(chunk);
                entry.Chunks[i] = null;
            }

            var actualHex = Convert.ToHexStringLower(SHA256.HashData(assembled));
            if (expectedSha256 is not null && !FixedTimeEqualsAscii(actualHex, expectedSha256.ToLowerInvariant()))
            {
                RunnerSecureBuffer.Zero(assembled);
                _entries.Remove(stageId);
                _reservedBytes -= entry.TotalBytes;
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Staged snapshot SHA-256 digest did not match.");
            }

            entry.Assembled = assembled;
            entry.Sha256Hex = actualHex;
            entry.Committed = true;
            return (entry.TotalBytes, actualHex);
        }
    }

    public bool Abort(string stageId)
    {
        lock (_gate)
        {
            if (!_entries.TryGetValue(stageId, out var entry)) return false;
            entry.ZeroBuffers();
            _entries.Remove(stageId);
            _reservedBytes -= entry.TotalBytes;
            return true;
        }
    }

    /// <summary>Transfers ownership of committed bytes directly to the caller (zero extra copy), releasing stage reservation immediately.</summary>
    public byte[] TakeCommittedBytes(string stageId, int maxBytes)
    {
        lock (_gate)
        {
            if (_disposed || !_entries.TryGetValue(stageId, out var entry) || !entry.Committed || entry.Assembled is null)
                throw new RunnerRequestException(RunnerErrorCodes.NotFound, "Committed staged snapshot was not found.");
            var assembled = entry.Assembled;
            entry.Assembled = null;
            _entries.Remove(stageId);
            _reservedBytes -= entry.TotalBytes;
            if (assembled.Length > maxBytes)
            {
                RunnerSecureBuffer.Zero(assembled);
                throw new RunnerRequestException(RunnerErrorCodes.TooLarge, $"Staged SSIS payload exceeds the {maxBytes / (1024 * 1024)} MiB in-memory limit.");
            }
            return assembled;
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            foreach (var entry in _entries.Values)
            {
                entry.ZeroBuffers();
            }
            _entries.Clear();
            _reservedBytes = 0;
        }
    }

    private static bool IsHexSha256(string value)
    {
        if (value.Length != 64) return false;
        foreach (var ch in value)
        {
            var isHex = (ch is >= '0' and <= '9') || (ch is >= 'a' and <= 'f') || (ch is >= 'A' and <= 'F');
            if (!isHex) return false;
        }
        return true;
    }

    private static bool FixedTimeEqualsAscii(string a, string b)
    {
        var aBytes = Encoding.ASCII.GetBytes(a);
        var bBytes = Encoding.ASCII.GetBytes(b);
        return CryptographicOperations.FixedTimeEquals(aBytes, bBytes);
    }
}
