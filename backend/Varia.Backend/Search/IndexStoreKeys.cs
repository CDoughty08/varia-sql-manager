using System.Buffers.Binary;
using System.Security.Cryptography;

namespace Varia.Backend.Search;

/// <summary>
/// The store's keys and sealing (docs/object-search.md, Saved index). Main's data key never leaves main's configure: the
/// backend derives five subkeys from it with HKDF, labelled "Varia index store v1 " and then "names" (row and scope ids, in
/// both modes), "header", "blocks", "filters" and "key-check". Each generation of a unit has a random 32-byte salt in its
/// row; its header key is HKDF of the header subkey and the salt, used once with a zero nonce, and its block key HKDF of the
/// blocks subkey and the salt, under which a block's 12-byte nonce is its section (32 bits) then its block number (64 bits),
/// so no nonce repeats under a key. Every seal's associated data is the store id, unit id, generation, section, block
/// number and length (a header's section and block are fixed values no block uses), so nothing can be moved to another
/// unit, generation or position, or cut short. In clear text a seal is the payload and a SHA-256 of the same associated data
/// and the payload: integrity against damage only, which nobody reading the file couldn't compute.
/// </summary>
internal sealed class IndexStoreKeys
{
    public const int SaltBytes = 32;
    public const int TagBytes = 16;
    public const int HashBytes = 32;
    private const int NonceBytes = 12;
    /// <summary>The header's place in the associated data: no section uses it.</summary>
    private const uint HeaderSection = uint.MaxValue;

    private readonly byte[] header, blocks, keyCheck;

    private IndexStoreKeys(bool encrypted, byte[] names, byte[] header, byte[] blocks, byte[] filters, byte[] keyCheck)
    {
        Encrypted = encrypted;
        Names = names;
        this.header = header;
        this.blocks = blocks;
        Filters = filters;
        this.keyCheck = keyCheck;
    }

    public bool Encrypted { get; }
    /// <summary>The HMAC key for scope and unit ids (<see cref="IndexStoreNames.ScopeId"/>, <see cref="IndexStoreNames.UnitId(byte[], byte[], IndexUnitKind, string, string?)"/>).</summary>
    public byte[] Names { get; }
    /// <summary>T-7's filters' subkey, derived now so the label set is fixed.</summary>
    internal byte[] Filters { get; }
    /// <summary>Overhead a sealed payload carries: the tag, or the clear hash.</summary>
    public int Overhead => Encrypted ? TagBytes : HashBytes;

    /// <summary>Derives the subkeys from main's 32-byte key. The names key is the one file names were hashed under before the store.</summary>
    public static IndexStoreKeys From(ReadOnlySpan<byte> key, bool encrypted) =>
        new(encrypted, IndexStoreNames.NameKey(key), Subkey(key, "header"), Subkey(key, "blocks"), Subkey(key, "filters"), Subkey(key, "key-check"));

    private static byte[] Subkey(ReadOnlySpan<byte> key, string label)
    {
        var derived = new byte[32];
        HKDF.DeriveKey(HashAlgorithmName.SHA256, key, derived, [], System.Text.Encoding.ASCII.GetBytes("Varia index store v1 " + label));
        return derived;
    }

    /// <summary>The key check written into <c>meta</c> and compared at open: HMAC of the store id under the key-check subkey, so a
    /// wrong key is told without opening any seal. In clear text it is the same HMAC (main's key still names the rows).</summary>
    public byte[] KeyCheck(byte[] storeId) => HMACSHA256.HashData(keyCheck, storeId);

    public static byte[] NewSalt() => RandomNumberGenerator.GetBytes(SaltBytes);

    /// <summary>One generation's sealing: its header key and block key, both from its salt.</summary>
    public Generation For(byte[] storeId, byte[] unitId, long generation, byte[] salt)
    {
        if (salt.Length != SaltBytes) throw new CryptographicException("salt");
        return new Generation(this, storeId, unitId, generation, Encrypted ? Derive(header, salt) : null, Encrypted ? Derive(blocks, salt) : null);
    }

    private static byte[] Derive(byte[] subkey, byte[] salt)
    {
        var derived = new byte[32];
        HKDF.DeriveKey(HashAlgorithmName.SHA256, subkey, derived, salt, []);
        return derived;
    }

    internal sealed class Generation(IndexStoreKeys keys, byte[] storeId, byte[] unitId, long generation, byte[]? headerKey, byte[]? blockKey)
    {
        public int Overhead => keys.Overhead;

        public byte[] SealHeader(ReadOnlySpan<byte> payload) => Seal(headerKey, HeaderSection, 0, payload);
        public byte[]? OpenHeader(ReadOnlySpan<byte> sealedHeader) => Open(headerKey, HeaderSection, 0, sealedHeader);
        public byte[] SealBlock(IndexSection section, long number, ReadOnlySpan<byte> payload) => Seal(blockKey, (uint)section, number, payload);
        /// <summary>The payload, or null when the block fails authentication (or its clear hash): a damaged or moved block.</summary>
        public byte[]? OpenBlock(IndexSection section, long number, ReadOnlySpan<byte> sealedBlock) => Open(blockKey, (uint)section, number, sealedBlock);

        /// <summary>Reusable opener for a cold scan over one generation's blocks: authenticates and decrypts in place into the
        /// caller's scratch buffer without allocating per block.</summary>
        public BlockOpener CreateBlockOpener() => new(this, blockKey, storeId.Length + unitId.Length + 8 + 4 + 8 + 4);

        internal sealed class BlockOpener : IDisposable
        {
            private readonly Generation owner;
            private readonly int adLength;
            private readonly AesGcm? gcm;

            public BlockOpener(Generation owner, byte[]? blockKey, int adLength)
            {
                this.owner = owner;
                this.adLength = adLength;
                gcm = blockKey is not null ? new AesGcm(blockKey, TagBytes) : null;
            }

            /// <summary>Authenticates and decrypts <paramref name="buffer"/>[0..<paramref name="sealedLength"/>] in place.
            /// Returns true with <paramref name="plainLength"/> when valid; false on authentication or hash failure.</summary>
            public bool TryOpenInPlace(IndexSection section, long number, Span<byte> buffer, int sealedLength, out int plainLength)
            {
                plainLength = 0;
                var overhead = owner.Overhead;
                if (sealedLength < overhead || sealedLength > buffer.Length) return false;
                var length = sealedLength - overhead;
                Span<byte> ad = adLength <= 128 ? stackalloc byte[adLength] : new byte[adLength];
                owner.WriteAssociated((uint)section, number, length, ad);
                if (gcm is null)
                {
                    Span<byte> hash = stackalloc byte[HashBytes];
                    Hash(ad, buffer[..length], hash);
                    if (!CryptographicOperations.FixedTimeEquals(hash, buffer.Slice(length, HashBytes))) return false;
                    plainLength = length;
                    return true;
                }
                Span<byte> nonce = stackalloc byte[NonceBytes];
                Nonce((uint)section, number, nonce);
                try
                {
                    var cipher = buffer[..length];
                    gcm.Decrypt(nonce, cipher, buffer.Slice(length, TagBytes), cipher, ad);
                    plainLength = length;
                    return true;
                }
                catch (AuthenticationTagMismatchException) { return false; }
            }

            public void Dispose() => gcm?.Dispose();
        }

        private byte[] Seal(byte[]? key, uint section, long number, ReadOnlySpan<byte> payload)
        {
            var result = new byte[payload.Length + keys.Overhead];
            var ad = Associated(section, number, payload.Length);
            if (key is null)
            {
                payload.CopyTo(result);
                Hash(ad, payload, result.AsSpan(payload.Length));
                return result;
            }
            Span<byte> nonce = stackalloc byte[NonceBytes];
            Nonce(section, number, nonce);
            using var gcm = new AesGcm(key, TagBytes);
            gcm.Encrypt(nonce, payload, result.AsSpan(0, payload.Length), result.AsSpan(payload.Length), ad);
            return result;
        }

        private byte[]? Open(byte[]? key, uint section, long number, ReadOnlySpan<byte> sealedBytes)
        {
            if (sealedBytes.Length < keys.Overhead) return null;
            var length = sealedBytes.Length - keys.Overhead;
            var ad = Associated(section, number, length);
            var plain = new byte[length];
            if (key is null)
            {
                Span<byte> hash = stackalloc byte[HashBytes];
                Hash(ad, sealedBytes[..length], hash);
                if (!CryptographicOperations.FixedTimeEquals(hash, sealedBytes[length..])) return null;
                sealedBytes[..length].CopyTo(plain);
                return plain;
            }
            Span<byte> nonce = stackalloc byte[NonceBytes];
            Nonce(section, number, nonce);
            try
            {
                using var gcm = new AesGcm(key, TagBytes);
                gcm.Decrypt(nonce, sealedBytes[..length], sealedBytes[length..], plain, ad);
                return plain;
            }
            catch (AuthenticationTagMismatchException) { return null; }
        }

        // The header's zero nonce: its key is used for that one seal only.
        private static void Nonce(uint section, long number, Span<byte> nonce)
        {
            if (section == HeaderSection) { nonce.Clear(); return; }
            BinaryPrimitives.WriteUInt32BigEndian(nonce, section);
            BinaryPrimitives.WriteInt64BigEndian(nonce[4..], number);
        }

        private byte[] Associated(uint section, long number, int length)
        {
            var ad = new byte[storeId.Length + unitId.Length + 8 + 4 + 8 + 4];
            WriteAssociated(section, number, length, ad);
            return ad;
        }

        private void WriteAssociated(uint section, long number, int length, Span<byte> ad)
        {
            var at = 0;
            storeId.CopyTo(ad[at..]); at += storeId.Length;
            unitId.CopyTo(ad[at..]); at += unitId.Length;
            BinaryPrimitives.WriteInt64BigEndian(ad[at..], generation); at += 8;
            BinaryPrimitives.WriteUInt32BigEndian(ad[at..], section); at += 4;
            BinaryPrimitives.WriteInt64BigEndian(ad[at..], number); at += 8;
            BinaryPrimitives.WriteInt32BigEndian(ad[at..], length);
        }

        private static void Hash(ReadOnlySpan<byte> ad, ReadOnlySpan<byte> payload, Span<byte> into)
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            hash.AppendData(ad);
            hash.AppendData(payload);
            hash.GetHashAndReset(into);
        }
    }
}
