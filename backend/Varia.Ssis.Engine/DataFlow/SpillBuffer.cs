using System.Buffers;
using System.Buffers.Binary;
using System.Data.SqlTypes;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Unicode;
using Varia.Ssis.Core.Expressions;

namespace Varia.Ssis.Engine.DataFlow;

/// <summary>
/// Thread-safe per-run encrypted spill disk quota tracker (fails closed with
/// <see cref="SsisEngineErrorCodes.SpillQuotaExceeded"/> before exceeding the configured budget).
/// </summary>
public sealed class SpillDiskQuota
{
    public const long DefaultMaxBytes = 256L * 1024 * 1024; // 256 MiB per run

    private readonly long _maxBytes;
    private long _usedBytes;

    public SpillDiskQuota(long maxBytes = DefaultMaxBytes)
    {
        if (maxBytes < 1024) throw new ArgumentOutOfRangeException(nameof(maxBytes));
        _maxBytes = maxBytes;
    }

    public long MaxBytes => _maxBytes;
    public long UsedBytes => Interlocked.Read(ref _usedBytes);

    public void ReserveOrThrow(long bytes)
    {
        if (bytes <= 0) return;
        while (true)
        {
            var current = Interlocked.Read(ref _usedBytes);
            if (bytes > _maxBytes - current)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.SpillQuotaExceeded,
                    $"Encrypted Data Flow spill disk quota exceeded ({current + bytes} bytes requested, limit {_maxBytes} bytes).");
            }
            if (Interlocked.CompareExchange(ref _usedBytes, current + bytes, current) == current)
            {
                return;
            }
        }
    }
}

/// <summary>
/// Ephemeral per-run AES-256-GCM encrypted temp-disk spill manager for blocking Data Flow transforms
/// (<c>Sort</c> and <c>Aggregate</c>). Generates a fresh 256-bit CSPRNG key per run, authenticates every chunk
/// with strictly unique 96-bit nonces (with overflow guards) and chunk-header associated data (AAD), opens temp
/// files with <see cref="FileOptions.DeleteOnClose"/> and owner-only permissions (<c>0600</c>/unlinked on POSIX;
/// protected owner-only DACL on Windows), enforces a hard per-run disk quota, and zeros sensitive key and
/// plaintext buffers via <see cref="CryptographicOperations.ZeroMemory"/> in <c>finally</c>.
/// </summary>
public sealed class EncryptedSpillStore : IDisposable
{
    internal static readonly byte[] ChunkMagic = [(byte)'V', (byte)'S', (byte)'P', (byte)'1'];
    internal const int HeaderLength = 4 + 4 + 4 + 12 + 16; // magic + chunkIndex + plaintextLen + nonce + tag
    internal const int MaxChunkPlaintextBytes = 64 * 1024 * 1024;

    private readonly byte[] _key = new byte[32];
    private readonly byte[] _runNoncePrefix = new byte[4];
    private AesGcm? _aesGcm;
    private readonly string _spillDir;
    private readonly List<EncryptedSpillPartition> _partitions = [];
    private readonly object _gate = new();
    private int _nextPartitionId;
    private bool _dirCreated;
    private bool _cryptoInitialized;
    private bool _disposed;

    public EncryptedSpillStore(long? diskQuotaBytes = null, string? rootTempDirectory = null)
    {
        Quota = new SpillDiskQuota(diskQuotaBytes ?? SpillDiskQuota.DefaultMaxBytes);

        var parentDir = string.IsNullOrWhiteSpace(rootTempDirectory) ? Path.GetTempPath() : rootTempDirectory;
        _spillDir = Path.Combine(parentDir, "varia-ssis-spill-" + Guid.NewGuid().ToString("N"));
    }

    public SpillDiskQuota Quota { get; }
    public string SpillDirectory
    {
        get
        {
            lock (_gate)
            {
                if (!_disposed)
                {
                    EnsureDirectoryCreatedLocked();
                }
            }
            return _spillDir;
        }
    }

    private void EnsureDirectoryCreatedLocked()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (!_dirCreated)
        {
            CreateOwnerOnlyDirectory(_spillDir);
            _dirCreated = true;
        }
    }

    private AesGcm EnsureCryptoInitializedLocked()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (!_cryptoInitialized)
        {
            RandomNumberGenerator.Fill(_key);
            RandomNumberGenerator.Fill(_runNoncePrefix);
            _aesGcm = new AesGcm(_key, 16);
            _cryptoInitialized = true;
        }
        return _aesGcm!;
    }

    public EncryptedSpillPartition CreatePartition(PipelineSchema schema)
    {
        ArgumentNullException.ThrowIfNull(schema);
        lock (_gate)
        {
            EnsureDirectoryCreatedLocked();
            EnsureCryptoInitializedLocked();
            if (_nextPartitionId >= int.MaxValue - 1)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.SpillQuotaExceeded,
                    "Encrypted spill partition counter reached maximum safe AES-GCM nonce limit.");
            }
            var partitionId = ++_nextPartitionId;
            var filePath = Path.Combine(_spillDir, $"part-{partitionId:D6}.vsp");
            var partition = new EncryptedSpillPartition(this, partitionId, filePath, schema);
            _partitions.Add(partition);
            return partition;
        }
    }

    internal static void CreateOwnerOnlyDirectory(string directoryPath)
    {
        if (!OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(directoryPath, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
        else
        {
            var security = BuildWindowsOwnerOnlyDirectorySecurity()
                ?? throw new SsisEngineException(
                    SsisEngineErrorCodes.PathSecurityError,
                    "Unable to construct Windows owner-only DACL for encrypted spill directory.");
            // M-39: Create directory atomically with owner-only DACL (zero TOCTOU window).
            FileSystemAclExtensions.CreateDirectory(security, directoryPath);
        }
    }

    [SupportedOSPlatform("windows")]
    private static DirectorySecurity? BuildWindowsOwnerOnlyDirectorySecurity()
    {
        using var identity = WindowsIdentity.GetCurrent();
        if (identity.User is null) return null;
        var security = new DirectorySecurity();
        security.SetOwner(identity.User);
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        security.AddAccessRule(new FileSystemAccessRule(
            identity.User,
            FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None,
            AccessControlType.Allow));
        return security;
    }

    [SupportedOSPlatform("windows")]
    internal static void ApplyWindowsOwnerOnlyDirectoryAcl(string directoryPath)
    {
        var security = BuildWindowsOwnerOnlyDirectorySecurity();
        if (security is null) return;
        new DirectoryInfo(directoryPath).SetAccessControl(security);
    }

    [SupportedOSPlatform("windows")]
    internal static void ApplyWindowsOwnerOnlyFileAcl(FileStream stream)
    {
        using var identity = WindowsIdentity.GetCurrent();
        if (identity.User is null) return;
        var security = new FileSecurity();
        security.SetOwner(identity.User);
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        security.AddAccessRule(new FileSystemAccessRule(
            identity.User,
            FileSystemRights.FullControl,
            AccessControlType.Allow));
        stream.SetAccessControl(security);
    }

    internal void EncryptChunk(
        int partitionId,
        int chunkIndex,
        int schemaColCount,
        ReadOnlySpan<byte> plaintext,
        Span<byte> nonce,
        Span<byte> ciphertext,
        Span<byte> tag)
    {
        lock (_gate)
        {
            var aesGcm = EnsureCryptoInitializedLocked();
            BuildNonce(partitionId, chunkIndex, nonce);
            Span<byte> aad = stackalloc byte[20];
            BuildAad(partitionId, chunkIndex, plaintext.Length, schemaColCount, aad);
            aesGcm.Encrypt(nonce, plaintext, ciphertext, tag, aad);
        }
    }

    internal void DecryptChunk(
        int partitionId,
        int expectedChunkIndex,
        int schemaColCount,
        ReadOnlySpan<byte> nonce,
        ReadOnlySpan<byte> ciphertext,
        ReadOnlySpan<byte> tag,
        Span<byte> plaintext)
    {
        lock (_gate)
        {
            var aesGcm = EnsureCryptoInitializedLocked();
            Span<byte> expectedNonce = stackalloc byte[12];
            BuildNonce(partitionId, expectedChunkIndex, expectedNonce);
            if (!CryptographicOperations.FixedTimeEquals(nonce, expectedNonce))
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.SpillCorrupted,
                    $"Encrypted spill chunk {expectedChunkIndex} nonce mismatch or chunk reordering detected.");
            }
            Span<byte> aad = stackalloc byte[20];
            BuildAad(partitionId, expectedChunkIndex, ciphertext.Length, schemaColCount, aad);
            try
            {
                aesGcm.Decrypt(nonce, ciphertext, tag, plaintext, aad);
            }
            catch (AuthenticationTagMismatchException ex)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.SpillCorrupted,
                    $"Encrypted spill chunk {expectedChunkIndex} failed AES-256-GCM authentication (file corrupted or tampered).",
                    ex);
            }
            catch (CryptographicException ex)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.SpillCorrupted,
                    $"Encrypted spill chunk {expectedChunkIndex} failed decryption.",
                    ex);
            }
        }
    }

    private void BuildNonce(int partitionId, int chunkIndex, Span<byte> nonce)
    {
        _runNoncePrefix.CopyTo(nonce[..4]);
        BinaryPrimitives.WriteInt32BigEndian(nonce.Slice(4, 4), partitionId);
        BinaryPrimitives.WriteInt32BigEndian(nonce.Slice(8, 4), chunkIndex);
    }

    private static void BuildAad(int partitionId, int chunkIndex, int plaintextLen, int schemaColCount, Span<byte> aad)
    {
        ChunkMagic.CopyTo(aad[..4]);
        BinaryPrimitives.WriteInt32BigEndian(aad.Slice(4, 4), partitionId);
        BinaryPrimitives.WriteInt32BigEndian(aad.Slice(8, 4), chunkIndex);
        BinaryPrimitives.WriteInt32BigEndian(aad.Slice(12, 4), plaintextLen);
        BinaryPrimitives.WriteInt32BigEndian(aad.Slice(16, 4), schemaColCount);
    }

    public void Dispose()
    {
        List<EncryptedSpillPartition> toDispose;
        bool shouldDeleteDir;
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            shouldDeleteDir = _dirCreated;
            toDispose = [.. _partitions];
            _partitions.Clear();
            _aesGcm?.Dispose();
            _aesGcm = null;
            if (_cryptoInitialized)
            {
                CryptographicOperations.ZeroMemory(_key);
                CryptographicOperations.ZeroMemory(_runNoncePrefix);
            }
        }

        foreach (var p in toDispose)
        {
            try { p.Dispose(); } catch { }
        }

        if (shouldDeleteDir)
        {
            try
            {
                if (Directory.Exists(_spillDir))
                {
                    Directory.Delete(_spillDir, recursive: true);
                }
            }
            catch
            {
                // Best-effort cleanup of empty spill directory.
            }
        }
    }
}

/// <summary>
/// One AES-256-GCM encrypted temp-disk spill partition backed by a <see cref="FileOptions.DeleteOnClose"/> stream.
/// Supports thread-safe sequential <see cref="PipelineBatch"/> chunk writing (auto-splitting batches over 64 MiB)
/// and streaming decryption with immediate plaintext buffer zeroing.
/// </summary>
public sealed class EncryptedSpillPartition : IDisposable
{
    private readonly EncryptedSpillStore _store;
    private readonly int _partitionId;
    private readonly PipelineSchema _schema;
    private readonly FileStream _stream;
    private readonly object _ioGate = new();
    private int _chunkCount;
    private long _totalEncryptedBytes;
    private bool _disposed;

    internal EncryptedSpillPartition(
        EncryptedSpillStore store,
        int partitionId,
        string filePath,
        PipelineSchema schema)
    {
        _store = store;
        _partitionId = partitionId;
        FilePath = filePath;
        _schema = schema;

        var opts = new FileStreamOptions
        {
            Mode = FileMode.CreateNew,
            Access = FileAccess.ReadWrite,
            Share = FileShare.None,
            BufferSize = 64 * 1024,
            Options = FileOptions.DeleteOnClose | FileOptions.RandomAccess,
        };
        if (!OperatingSystem.IsWindows())
        {
            opts.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        }
        _stream = new FileStream(filePath, opts);
        if (!OperatingSystem.IsWindows())
        {
            // Immediately unlink on POSIX while keeping the open file descriptor valid until Dispose().
            try { File.Delete(filePath); } catch { }
        }
        else
        {
            // Explicitly lock file DACL to current Windows user owner-only on the open stream handle.
            try { EncryptedSpillStore.ApplyWindowsOwnerOnlyFileAcl(_stream); } catch { }
        }
    }

    public string FilePath { get; }
    public int ChunkCount { get { lock (_ioGate) return _chunkCount; } }
    public long TotalEncryptedBytes { get { lock (_ioGate) return _totalEncryptedBytes; } }
    internal int MaxChunkPlaintextBytes { get; set; } = EncryptedSpillStore.MaxChunkPlaintextBytes;

    public void WriteBatch(PipelineBatch batch)
    {
        ArgumentNullException.ThrowIfNull(batch);
        if (batch.RowCount == 0) return;

        lock (_ioGate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            WriteRowRangeLocked(batch, 0, batch.RowCount);
        }
    }

    private void WriteRowRangeLocked(PipelineBatch batch, int startRow, int rowCount)
    {
        if (rowCount <= 0) return;

        using var ms = new MemoryStream(Math.Max(256, (int)Math.Min(batch.EstimatedBytes, 1024 * 1024)));
        byte[]? rentedFrame = null;
        try
        {
            SerializeBatchRangeInto(ms, batch, startRow, rowCount);
            var plainLen = (int)ms.Length;
            if (plainLen > MaxChunkPlaintextBytes)
            {
                if (rowCount <= 1)
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.SpillQuotaExceeded,
                        $"Single row plaintext size ({plainLen} bytes) exceeds maximum encrypted spill chunk ceiling ({MaxChunkPlaintextBytes} bytes).");
                }
                ZeroMemoryStreamBuffer(ms);
                var mid = rowCount / 2;
                WriteRowRangeLocked(batch, startRow, mid);
                WriteRowRangeLocked(batch, startRow + mid, rowCount - mid);
                return;
            }

            if (_chunkCount >= int.MaxValue - 1)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.SpillQuotaExceeded,
                    "Encrypted spill chunk counter reached maximum safe AES-GCM nonce limit.");
            }

            var chunkIndex = _chunkCount;
            var frameBytes = EncryptedSpillStore.HeaderLength + plainLen;
            _store.Quota.ReserveOrThrow(frameBytes);

            rentedFrame = ArrayPool<byte>.Shared.Rent(frameBytes);
            var frameSpan = rentedFrame.AsSpan(0, frameBytes);
            EncryptedSpillStore.ChunkMagic.CopyTo(frameSpan[..4]);
            BinaryPrimitives.WriteInt32BigEndian(frameSpan.Slice(4, 4), chunkIndex);
            BinaryPrimitives.WriteInt32BigEndian(frameSpan.Slice(8, 4), plainLen);

            var nonceSpan = frameSpan.Slice(12, 12);
            var tagSpan = frameSpan.Slice(24, 16);
            var cipherSpan = frameSpan.Slice(40, plainLen);

            ms.TryGetBuffer(out var plainSegment);
            var plainSpan = plainSegment.Array!.AsSpan(plainSegment.Offset, plainLen);
            _store.EncryptChunk(_partitionId, chunkIndex, _schema.Count, plainSpan, nonceSpan, cipherSpan, tagSpan);

            _stream.Seek(0, SeekOrigin.End);
            _stream.Write(rentedFrame, 0, frameBytes);
            _stream.Flush(flushToDisk: false);

            _chunkCount = checked(_chunkCount + 1);
            _totalEncryptedBytes += frameBytes;
        }
        finally
        {
            ZeroMemoryStreamBuffer(ms);
            if (rentedFrame is not null)
            {
                ArrayPool<byte>.Shared.Return(rentedFrame);
            }
        }
    }

    private static void ZeroMemoryStreamBuffer(MemoryStream ms)
    {
        if (ms.TryGetBuffer(out var internalBuf) && internalBuf.Array is not null)
        {
            CryptographicOperations.ZeroMemory(internalBuf.Array.AsSpan(internalBuf.Offset, internalBuf.Count));
        }
    }

    public IEnumerable<PipelineBatch> ReadAllBatches()
    {
        int totalChunks;
        long nextOffset = 0;
        lock (_ioGate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            totalChunks = _chunkCount;
        }

        var header = new byte[EncryptedSpillStore.HeaderLength];
        for (var expectedChunk = 0; expectedChunk < totalChunks; expectedChunk++)
        {
            PipelineBatch decoded;
            byte[]? cipher = null;
            byte[]? plaintext = null;
            var plainLen = 0;
            try
            {
                lock (_ioGate)
                {
                    ObjectDisposedException.ThrowIf(_disposed, this);
                    _stream.Seek(nextOffset, SeekOrigin.Begin);
                    ReadExact(_stream, header, header.Length, expectedChunk);

                    if (!header.AsSpan(0, 4).SequenceEqual(EncryptedSpillStore.ChunkMagic))
                    {
                        throw new SsisEngineException(
                            SsisEngineErrorCodes.SpillCorrupted,
                            $"Encrypted spill chunk {expectedChunk} has invalid header magic.");
                    }

                    var storedIndex = BinaryPrimitives.ReadInt32BigEndian(header.AsSpan(4, 4));
                    plainLen = BinaryPrimitives.ReadInt32BigEndian(header.AsSpan(8, 4));
                    if (storedIndex != expectedChunk || plainLen < 0 || plainLen > EncryptedSpillStore.MaxChunkPlaintextBytes)
                    {
                        throw new SsisEngineException(
                            SsisEngineErrorCodes.SpillCorrupted,
                            $"Encrypted spill chunk {expectedChunk} has corrupted framing metadata.");
                    }

                    cipher = ArrayPool<byte>.Shared.Rent(Math.Max(1, plainLen));
                    ReadExact(_stream, cipher, plainLen, expectedChunk);
                    nextOffset = _stream.Position;
                }

                plaintext = ArrayPool<byte>.Shared.Rent(Math.Max(1, plainLen));
                _store.DecryptChunk(
                    _partitionId,
                    expectedChunk,
                    _schema.Count,
                    header.AsSpan(12, 12),
                    cipher.AsSpan(0, plainLen),
                    header.AsSpan(24, 16),
                    plaintext.AsSpan(0, plainLen));

                // Deserialize completely BEFORE yield return so plaintext is zeroed immediately in finally.
                decoded = DeserializeBatch(_schema, plaintext, plainLen);
            }
            finally
            {
                if (plaintext is not null)
                {
                    CryptographicOperations.ZeroMemory(plaintext.AsSpan(0, plainLen));
                    ArrayPool<byte>.Shared.Return(plaintext);
                }
                if (cipher is not null)
                {
                    ArrayPool<byte>.Shared.Return(cipher);
                }
            }

            yield return decoded;
        }
    }

    internal byte[] ReadRawOnDiskBytesForTest()
    {
        lock (_ioGate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var savedPos = _stream.Position;
            try
            {
                _stream.Flush();
                var bytes = new byte[_stream.Length];
                _stream.Seek(0, SeekOrigin.Begin);
                var read = 0;
                while (read < bytes.Length)
                {
                    var n = _stream.Read(bytes, read, bytes.Length - read);
                    if (n <= 0) break;
                    read += n;
                }
                return bytes;
            }
            finally
            {
                _stream.Seek(savedPos, SeekOrigin.Begin);
            }
        }
    }

    internal void TamperByteForTest(long offset)
    {
        lock (_ioGate)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var savedPos = _stream.Position;
            try
            {
                _stream.Seek(offset, SeekOrigin.Begin);
                var b = _stream.ReadByte();
                if (b < 0) throw new ArgumentOutOfRangeException(nameof(offset));
                _stream.Seek(offset, SeekOrigin.Begin);
                _stream.WriteByte((byte)(b ^ 0xFF));
                _stream.Flush();
            }
            finally
            {
                _stream.Seek(savedPos, SeekOrigin.Begin);
            }
        }
    }

    private static void ReadExact(Stream stream, byte[] buffer, int length, int chunkIndex)
    {
        var offset = 0;
        while (offset < length)
        {
            var n = stream.Read(buffer, offset, length - offset);
            if (n <= 0)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.SpillCorrupted,
                    $"Encrypted spill chunk {chunkIndex} was truncated unexpectedly.");
            }
            offset += n;
        }
    }

    private static void SerializeBatchRangeInto(MemoryStream ms, PipelineBatch batch, int startRow, int rowCount)
    {
        using var bw = new BinaryWriter(ms, Encoding.UTF8, leaveOpen: true);

        bw.Write(rowCount);
        bw.Write(batch.Columns.Length);

        Span<byte> guidBuf = stackalloc byte[16];
        Span<byte> smallUtf8 = stackalloc byte[512];
        try
        {
        var endRow = startRow + rowCount;
        for (var c = 0; c < batch.Columns.Length; c++)
        {
            var col = batch.Columns[c];
            var kind = col.Column.DataType.Kind;
            bw.Write((byte)kind);

            for (var r = startRow; r < endRow; r++)
            {
                if (col.IsNull(r))
                {
                    bw.Write((byte)0);
                    continue;
                }
                bw.Write((byte)1);
                switch (kind)
                {
                    case SsisDataTypeKind.Bool: bw.Write(col.GetBool(r)); break;
                    case SsisDataTypeKind.I1: bw.Write(col.GetSByte(r)); break;
                    case SsisDataTypeKind.I2: bw.Write(col.GetInt16(r)); break;
                    case SsisDataTypeKind.I4: bw.Write(col.GetInt32(r)); break;
                    case SsisDataTypeKind.I8: bw.Write(col.GetInt64(r)); break;
                    case SsisDataTypeKind.UI1: bw.Write(col.GetByte(r)); break;
                    case SsisDataTypeKind.UI2: bw.Write(col.GetUInt16(r)); break;
                    case SsisDataTypeKind.UI4: bw.Write(col.GetUInt32(r)); break;
                    case SsisDataTypeKind.UI8: bw.Write(col.GetUInt64(r)); break;
                    case SsisDataTypeKind.R4: bw.Write(col.GetSingle(r)); break;
                    case SsisDataTypeKind.R8: bw.Write(col.GetDouble(r)); break;
                    case SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric:
                    {
                        var sd = col.GetSqlDecimal(r);
                        bw.Write(sd.Precision);
                        bw.Write(sd.Scale);
                        bw.Write(sd.IsPositive);
                        var data = sd.Data;
                        bw.Write(data[0]);
                        bw.Write(data[1]);
                        bw.Write(data[2]);
                        bw.Write(data[3]);
                        break;
                    }
                    case SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                        or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime:
                        bw.Write(col.GetDateTime(r).ToBinary());
                        break;
                    case SsisDataTypeKind.DbTimestampOffset:
                    {
                        var dto = col.GetDateTimeOffset(r);
                        bw.Write(dto.Ticks);
                        bw.Write((short)dto.Offset.TotalMinutes);
                        break;
                    }
                    case SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2:
                        bw.Write(col.GetTimeSpan(r).Ticks);
                        break;
                    case SsisDataTypeKind.Guid:
                        col.GetGuid(r).TryWriteBytes(guidBuf);
                        bw.Write(guidBuf);
                        break;
                    case SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText:
                    {
                        var str = col.GetString(r) ?? string.Empty;
                        WriteStringPooled(bw, str, smallUtf8);
                        break;
                    }
                    case SsisDataTypeKind.Bytes or SsisDataTypeKind.Image:
                    {
                        var b = col.GetBytes(r) ?? [];
                        bw.Write(b.Length);
                        bw.Write(b);
                        break;
                    }
                    default:
                    {
                        var s = col.GetValueAsObject(r)?.ToString() ?? string.Empty;
                        WriteStringPooled(bw, s, smallUtf8);
                        break;
                    }
                }
            }
        }

        }
        finally
        {
            CryptographicOperations.ZeroMemory(smallUtf8);
        }
        bw.Flush();
    }

    // A source can truncate DT_WSTR between surrogate halves. Keep the usual UTF-8 byte count
    // for valid text. A negative character count marks raw UTF-16 in this process-local spill.
    private static void WriteStringPooled(BinaryWriter bw, string value, Span<byte> stackBuf)
    {
        if (value.Length == 0)
        {
            bw.Write(0);
            return;
        }
        var maxBytes = Encoding.UTF8.GetMaxByteCount(value.Length);
        var rented = maxBytes <= stackBuf.Length ? null : ArrayPool<byte>.Shared.Rent(maxBytes);
        var buffer = rented is null ? stackBuf : rented.AsSpan();
        var actual = 0;
        try
        {
            if (Utf8.FromUtf16(value, buffer, out _, out actual, replaceInvalidSequences: false) == OperationStatus.Done)
            {
                bw.Write(actual);
                bw.Write(buffer[..actual]);
            }
            else
            {
                bw.Write(-value.Length);
                bw.Write(MemoryMarshal.AsBytes(value.AsSpan()));
            }
        }
        finally
        {
            if (rented is not null)
            {
                CryptographicOperations.ZeroMemory(buffer[..actual]);
                ArrayPool<byte>.Shared.Return(rented);
            }
        }
    }

    private static string ReadStringPooled(BinaryReader br, int len, Span<byte> stackBuf)
    {
        if (len == 0) return string.Empty;
        if (len < 0)
        {
            if (-(long)len * sizeof(char) > br.BaseStream.Length - br.BaseStream.Position)
                throw new SsisEngineException(SsisEngineErrorCodes.SpillCorrupted, "Encrypted spill string payload was truncated.");
            return string.Create(-len, br, static (chars, reader) =>
            {
                var bytes = MemoryMarshal.AsBytes(chars);
                if (reader.Read(bytes) != bytes.Length)
                    throw new SsisEngineException(SsisEngineErrorCodes.SpillCorrupted, "Encrypted spill string payload was truncated.");
            });
        }
        if (len <= stackBuf.Length)
        {
            var slice = stackBuf[..len];
            try
            {
                var read = br.Read(slice);
                if (read != len)
                {
                    throw new SsisEngineException(SsisEngineErrorCodes.SpillCorrupted, "Encrypted spill string payload was truncated.");
                }
                return Encoding.UTF8.GetString(slice);
            }
            finally
            {
                CryptographicOperations.ZeroMemory(slice);
            }
        }

        var rented = ArrayPool<byte>.Shared.Rent(len);
        try
        {
            var slice = rented.AsSpan(0, len);
            var read = br.Read(slice);
            if (read != len)
            {
                throw new SsisEngineException(SsisEngineErrorCodes.SpillCorrupted, "Encrypted spill string payload was truncated.");
            }
            return Encoding.UTF8.GetString(slice);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(rented.AsSpan(0, len));
            ArrayPool<byte>.Shared.Return(rented);
        }
    }

    private static PipelineBatch DeserializeBatch(PipelineSchema schema, byte[] plaintext, int plainLen)
    {
        using var ms = new MemoryStream(plaintext, 0, plainLen, writable: false);
        using var br = new BinaryReader(ms, Encoding.UTF8, leaveOpen: true);

        var rowCount = br.ReadInt32();
        var colCount = br.ReadInt32();
        if (colCount != schema.Count || rowCount < 0)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.SpillCorrupted,
                "Encrypted spill payload schema mismatch.");
        }

        var batch = new PipelineBatch(schema, Math.Max(1, rowCount));
        batch.SetRowCount(rowCount);

        Span<byte> guidBuf = stackalloc byte[16];
        Span<byte> smallUtf8 = stackalloc byte[512];
        for (var c = 0; c < colCount; c++)
        {
            var col = batch.Columns[c];
            var kind = (SsisDataTypeKind)br.ReadByte();
            for (var r = 0; r < rowCount; r++)
            {
                var present = br.ReadByte();
                if (present == 0)
                {
                    col.SetNull(r);
                    continue;
                }

                switch (kind)
                {
                    case SsisDataTypeKind.Bool: col.SetBool(r, br.ReadBoolean()); break;
                    case SsisDataTypeKind.I1: col.SetSByte(r, br.ReadSByte()); break;
                    case SsisDataTypeKind.I2: col.SetInt16(r, br.ReadInt16()); break;
                    case SsisDataTypeKind.I4: col.SetInt32(r, br.ReadInt32()); break;
                    case SsisDataTypeKind.I8: col.SetInt64(r, br.ReadInt64()); break;
                    case SsisDataTypeKind.UI1: col.SetByte(r, br.ReadByte()); break;
                    case SsisDataTypeKind.UI2: col.SetUInt16(r, br.ReadUInt16()); break;
                    case SsisDataTypeKind.UI4: col.SetUInt32(r, br.ReadUInt32()); break;
                    case SsisDataTypeKind.UI8: col.SetUInt64(r, br.ReadUInt64()); break;
                    case SsisDataTypeKind.R4: col.SetSingle(r, br.ReadSingle()); break;
                    case SsisDataTypeKind.R8: col.SetDouble(r, br.ReadDouble()); break;
                    case SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric:
                    {
                        var prec = br.ReadByte();
                        var scale = br.ReadByte();
                        var isPos = br.ReadBoolean();
                        var d0 = br.ReadInt32();
                        var d1 = br.ReadInt32();
                        var d2 = br.ReadInt32();
                        var d3 = br.ReadInt32();
                        col.SetSqlDecimal(r, new SqlDecimal(prec, scale, isPos, d0, d1, d2, d3));
                        break;
                    }
                    case SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                        or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime:
                        col.SetDateTime(r, DateTime.FromBinary(br.ReadInt64()));
                        break;
                    case SsisDataTypeKind.DbTimestampOffset:
                    {
                        var ticks = br.ReadInt64();
                        var offsetMin = br.ReadInt16();
                        col.SetDateTimeOffset(r, new DateTimeOffset(ticks, TimeSpan.FromMinutes(offsetMin)));
                        break;
                    }
                    case SsisDataTypeKind.DbTime or SsisDataTypeKind.DbTime2:
                        col.SetTimeSpan(r, new TimeSpan(br.ReadInt64()));
                        break;
                    case SsisDataTypeKind.Guid:
                        if (br.Read(guidBuf) != 16)
                            throw new SsisEngineException(SsisEngineErrorCodes.SpillCorrupted, "Encrypted spill GUID payload was truncated.");
                        col.SetGuid(r, new Guid(guidBuf));
                        break;
                    case SsisDataTypeKind.Str or SsisDataTypeKind.Wstr or SsisDataTypeKind.Text or SsisDataTypeKind.NText:
                    {
                        var len = br.ReadInt32();
                        col.SetString(r, ReadStringPooled(br, len, smallUtf8));
                        break;
                    }
                    case SsisDataTypeKind.Bytes or SsisDataTypeKind.Image:
                    {
                        var len = br.ReadInt32();
                        col.SetBytes(r, br.ReadBytes(len));
                        break;
                    }
                    default:
                    {
                        var len = br.ReadInt32();
                        col.SetValueDirect(r, ReadStringPooled(br, len, smallUtf8));
                        break;
                    }
                }
            }
        }

        for (var r = 0; r < rowCount; r++) batch.CommitRowEstimatedBytes(r);
        return batch;
    }

    public void Dispose()
    {
        lock (_ioGate)
        {
            if (_disposed) return;
            _disposed = true;
            try { _stream.Dispose(); } catch { }
        }
        try
        {
            if (File.Exists(FilePath))
            {
                File.Delete(FilePath);
            }
        }
        catch
        {
            // FileOptions.DeleteOnClose already unlinks/removes the file on close.
        }
    }
}
