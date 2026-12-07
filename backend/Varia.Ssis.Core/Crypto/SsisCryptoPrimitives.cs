using System.Security.Cryptography;
using System.Text;

namespace Varia.Ssis.Core.Crypto;

internal enum SsisPaddingScheme
{
    /// <summary>W3C XML Encryption Section 5.2 (ISO 10126): N-1 random bytes followed by N.</summary>
    Iso10126 = 0,
    /// <summary>PKCS#7 padding: N bytes each with value N (used by SSIS project/parameter/conmgr attributes).</summary>
    Pkcs7 = 1,
}

/// <summary>
/// Pure cross-platform .NET 11 cryptographic primitives matching Microsoft SQL Server Integration Services
/// password protection (AES-256-CBC with PBKDF2-HMAC-SHA1 and 3DES-CBC with CryptoAPI SHA-1 key derivation).
/// Zero P/Invoke, zero Windows CryptoAPI/DPAPI dependencies, and strict memory zeroing of sensitive buffers.
/// </summary>
internal static class SsisCryptoPrimitives
{
    public const string Aes256CbcAlgorithmUri = "http://www.w3.org/2001/04/xmlenc#aes256-cbc";
    public const string TripleDesCbcAlgorithmUri = "http://www.w3.org/2001/04/xmlenc#tripledes-cbc";
    public const string XmlEncElementTypeUri = "http://www.w3.org/2001/04/xmlenc#Element";

    public const int Pbkdf2Iterations = 1000;
    public const int AesKeyLength = 32;
    public const int AesBlockSize = 16;
    public const int AesSaltLength = 8;

    public const int TripleDesKeyLength = 24;
    public const int TripleDesBlockSize = 8;
    public const int TripleDesSaltLength = 7;

    internal const int MaxCiphertextBytes = 256 * 1024 * 1024;
    private const int MaxSaltBytes = 256;

    internal static readonly UTF8Encoding StrictUtf8NoBom = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);
    internal static readonly UTF8Encoding Utf8WithBom = new(encoderShouldEmitUTF8Identifier: true, throwOnInvalidBytes: true);

    public static string GetAlgorithmUri(SsisCipherAlgorithm algorithm) => algorithm switch
    {
        SsisCipherAlgorithm.Aes256Cbc => Aes256CbcAlgorithmUri,
        SsisCipherAlgorithm.TripleDesCbc => TripleDesCbcAlgorithmUri,
        _ => throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedAlgorithm, "Unsupported SSIS cipher algorithm."),
    };

    public static SsisCipherAlgorithm ParseAlgorithmUri(string? algorithmUri, bool allowOmittedAsTripleDes)
    {
        if (string.IsNullOrWhiteSpace(algorithmUri))
        {
            if (allowOmittedAsTripleDes)
            {
                return SsisCipherAlgorithm.TripleDesCbc;
            }
            throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedAlgorithm, "Encrypted SSIS element is missing its encryption algorithm URI.");
        }

        var trimmed = algorithmUri.Trim();
        if (trimmed.Equals(Aes256CbcAlgorithmUri, StringComparison.Ordinal))
        {
            return SsisCipherAlgorithm.Aes256Cbc;
        }
        if (trimmed.Equals(TripleDesCbcAlgorithmUri, StringComparison.Ordinal))
        {
            return SsisCipherAlgorithm.TripleDesCbc;
        }

        throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedAlgorithm, "Unsupported SSIS encryption algorithm URI.");
    }

    public static int GetKeyLength(SsisCipherAlgorithm algorithm) => algorithm switch
    {
        SsisCipherAlgorithm.Aes256Cbc => AesKeyLength,
        SsisCipherAlgorithm.TripleDesCbc => TripleDesKeyLength,
        _ => throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedAlgorithm, "Unsupported SSIS cipher algorithm."),
    };

    public static int GetBlockSize(SsisCipherAlgorithm algorithm) => algorithm switch
    {
        SsisCipherAlgorithm.Aes256Cbc => AesBlockSize,
        SsisCipherAlgorithm.TripleDesCbc => TripleDesBlockSize,
        _ => throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedAlgorithm, "Unsupported SSIS cipher algorithm."),
    };

    public static int GetSaltLength(SsisCipherAlgorithm algorithm) => algorithm switch
    {
        SsisCipherAlgorithm.Aes256Cbc => AesSaltLength,
        SsisCipherAlgorithm.TripleDesCbc => TripleDesSaltLength,
        _ => throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedAlgorithm, "Unsupported SSIS cipher algorithm."),
    };

    public static byte[] EncodePasswordUtf8(ReadOnlySpan<char> password)
    {
        if (password.IsEmpty)
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "SSIS protection password cannot be empty.");
        }

        byte[]? bytes = null;
        try
        {
            var byteCount = StrictUtf8NoBom.GetByteCount(password);
            bytes = new byte[byteCount];
            StrictUtf8NoBom.GetBytes(password, bytes);
            return bytes;
        }
        catch (EncoderFallbackException)
        {
            if (bytes is not null)
            {
                CryptographicOperations.ZeroMemory(bytes);
            }
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "SSIS protection password contains invalid Unicode characters.");
        }
    }

    public static byte[] DecodeSalt(string? saltBase64)
    {
        if (string.IsNullOrWhiteSpace(saltBase64))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidSalt, "Encrypted SSIS payload is missing a Salt value.");
        }

        byte[] salt;
        try
        {
            salt = Convert.FromBase64String(saltBase64.Trim());
        }
        catch (FormatException)
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidSalt, "Encrypted SSIS Salt is not valid base64.");
        }

        if (salt.Length == 0 || salt.Length > MaxSaltBytes)
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidSalt, "Encrypted SSIS Salt has an invalid length.");
        }

        return salt;
    }

    public static byte[] DecodeIv(string? ivBase64, int? expectedLength = null)
    {
        if (string.IsNullOrWhiteSpace(ivBase64))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidIv, "Encrypted SSIS payload is missing an IV value.");
        }

        byte[] iv;
        try
        {
            iv = Convert.FromBase64String(ivBase64.Trim());
        }
        catch (FormatException)
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidIv, "Encrypted SSIS IV is not valid base64.");
        }

        if (expectedLength is not null)
        {
            if (iv.Length != expectedLength.Value)
            {
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidIv, "Encrypted SSIS IV length does not match the cipher block size.");
            }
        }
        else if (iv.Length is not (AesBlockSize or TripleDesBlockSize))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidIv, "Encrypted SSIS IV length must be 8 bytes (3DES-CBC) or 16 bytes (AES-256-CBC).");
        }

        return iv;
    }

    public static byte[] DecodeBase64Ciphertext(string? base64)
    {
        if (string.IsNullOrWhiteSpace(base64))
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "Encrypted SSIS payload is missing ciphertext.");
        }

        var trimmed = base64.Trim();
        var maxBase64Chars = ((long)MaxCiphertextBytes / 3 + 2) * 4;
        // Count non-whitespace chars so line-wrapped base64 near MaxCiphertextBytes is accepted while still bounding allocations.
        long nonWhitespace = 0;
        long whitespace = 0;
        foreach (var ch in trimmed)
        {
            if (char.IsWhiteSpace(ch))
            {
                if (++whitespace > maxBase64Chars)
                {
                    throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "Encrypted SSIS ciphertext exceeds the maximum allowed size.");
                }
            }
            else if (++nonWhitespace > maxBase64Chars)
            {
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "Encrypted SSIS ciphertext exceeds the maximum allowed size.");
            }
        }

        byte[] bytes;
        try
        {
            bytes = Convert.FromBase64String(trimmed);
        }
        catch (FormatException)
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "Encrypted SSIS ciphertext is not valid base64.");
        }

        if (bytes.Length == 0 || bytes.Length > MaxCiphertextBytes)
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "Encrypted SSIS ciphertext has an invalid length.");
        }

        return bytes;
    }

    public static void DeriveKey(
        ReadOnlySpan<byte> passwordUtf8,
        ReadOnlySpan<byte> salt,
        SsisCipherAlgorithm algorithm,
        Span<byte> destinationKey)
    {
        if (passwordUtf8.IsEmpty)
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "SSIS protection password cannot be empty.");
        }

        switch (algorithm)
        {
            case SsisCipherAlgorithm.Aes256Cbc:
                if (destinationKey.Length != AesKeyLength)
                {
                    throw new ArgumentException("AES-256 key buffer must be 32 bytes.", nameof(destinationKey));
                }
                if (salt.IsEmpty)
                {
                    throw new SsisCoreException(SsisCryptoErrorCodes.InvalidSalt, "AES-256-CBC requires a non-empty Salt.");
                }
                Rfc2898DeriveBytes.Pbkdf2(passwordUtf8, salt, destinationKey, Pbkdf2Iterations, HashAlgorithmName.SHA1);
                break;

            case SsisCipherAlgorithm.TripleDesCbc:
                if (destinationKey.Length != TripleDesKeyLength)
                {
                    throw new ArgumentException("3DES key buffer must be 24 bytes.", nameof(destinationKey));
                }
                DeriveTripleDesCapiKey(passwordUtf8, destinationKey);
                break;

            default:
                throw new SsisCoreException(SsisCryptoErrorCodes.UnsupportedAlgorithm, "Unsupported SSIS cipher algorithm.");
        }
    }

    /// <summary>
    /// Pure managed implementation of Windows CryptoAPI <c>CryptDeriveKey(CALG_3DES, CALG_SHA1)</c>
    /// over <c>SHA1(UTF8(password))</c>, matching Microsoft SSIS's <c>PasswordDeriveBytes.CryptDeriveKey</c>
    /// output bit-for-bit (including DES odd parity adjustment) on Windows, Linux, and macOS.
    /// </summary>
    private static void DeriveTripleDesCapiKey(ReadOnlySpan<byte> passwordUtf8, Span<byte> destinationKey)
    {
        Span<byte> baseHash = stackalloc byte[20];
        Span<byte> ipad = stackalloc byte[64];
        Span<byte> opad = stackalloc byte[64];
        Span<byte> h1 = stackalloc byte[20];
        Span<byte> h2 = stackalloc byte[20];

        try
        {
            SHA1.HashData(passwordUtf8, baseHash);
            ipad.Fill(0x36);
            opad.Fill(0x5C);
            for (var i = 0; i < baseHash.Length; i++)
            {
                ipad[i] ^= baseHash[i];
                opad[i] ^= baseHash[i];
            }

            SHA1.HashData(ipad, h1);
            SHA1.HashData(opad, h2);

            h1.CopyTo(destinationKey[..20]);
            h2[..4].CopyTo(destinationKey[20..24]);

            // Apply DES odd parity to each key byte to match CAPI CryptDeriveKey output bit-for-bit.
            for (var i = 0; i < destinationKey.Length; i++)
            {
                var b = destinationKey[i] & 0xFE;
                var bits = int.PopCount(b);
                destinationKey[i] = (byte)((bits & 1) == 0 ? (b | 1) : b);
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(baseHash);
            CryptographicOperations.ZeroMemory(ipad);
            CryptographicOperations.ZeroMemory(opad);
            CryptographicOperations.ZeroMemory(h1);
            CryptographicOperations.ZeroMemory(h2);
        }
    }

    public static byte[] EncryptCbc(
        ReadOnlySpan<byte> plaintext,
        ReadOnlySpan<byte> key,
        ReadOnlySpan<byte> iv,
        SsisCipherAlgorithm algorithm,
        SsisPaddingScheme padding)
    {
        var blockSize = GetBlockSize(algorithm);
        if (iv.Length != blockSize)
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidIv, "IV length does not match cipher block size.");
        }

        if (plaintext.Length > MaxCiphertextBytes - blockSize)
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "SSIS plaintext exceeds the maximum allowed encryption size.");
        }

        var padLen = blockSize - (plaintext.Length % blockSize);
        var padded = new byte[plaintext.Length + padLen];
        try
        {
            plaintext.CopyTo(padded);
            if (padding == SsisPaddingScheme.Iso10126)
            {
                if (padLen > 1)
                {
                    RandomNumberGenerator.Fill(padded.AsSpan(plaintext.Length, padLen - 1));
                }
                padded[^1] = (byte)padLen;
            }
            else
            {
                padded.AsSpan(plaintext.Length, padLen).Fill((byte)padLen);
            }

            var ciphertext = new byte[padded.Length];
            if (algorithm == SsisCipherAlgorithm.Aes256Cbc)
            {
                var keyCopy = key.ToArray();
                try
                {
                    using var aes = Aes.Create();
                    aes.Key = keyCopy;
                    try
                    {
                        aes.EncryptCbc(padded, iv, ciphertext, PaddingMode.None);
                    }
                    finally
                    {
                        aes.Clear();
                    }
                }
                finally
                {
                    CryptographicOperations.ZeroMemory(keyCopy);
                }
            }
            else
            {
                var keyCopy = key.ToArray();
                try
                {
                    if (TripleDES.IsWeakKey(keyCopy))
                    {
                        throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Derived 3DES key is a weak key.");
                    }
                    using var tdes = TripleDES.Create();
                    tdes.Key = keyCopy;
                    try
                    {
                        tdes.EncryptCbc(padded, iv, ciphertext, PaddingMode.None);
                    }
                    finally
                    {
                        tdes.Clear();
                    }
                }
                finally
                {
                    CryptographicOperations.ZeroMemory(keyCopy);
                }
            }

            return ciphertext;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(padded);
        }
    }

    public static byte[] DecryptCbc(
        ReadOnlySpan<byte> ciphertext,
        ReadOnlySpan<byte> key,
        ReadOnlySpan<byte> iv,
        SsisCipherAlgorithm algorithm,
        SsisPaddingScheme padding)
    {
        var blockSize = GetBlockSize(algorithm);
        if (iv.Length != blockSize)
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidIv, "IV length does not match cipher block size.");
        }

        if (ciphertext.Length == 0 || ciphertext.Length % blockSize != 0)
        {
            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidEncryptedPayload, "Encrypted SSIS ciphertext length is not a valid multiple of the cipher block size.");
        }

        var padded = new byte[ciphertext.Length];
        try
        {
            try
            {
                if (algorithm == SsisCipherAlgorithm.Aes256Cbc)
                {
                    var keyCopy = key.ToArray();
                    try
                    {
                        using var aes = Aes.Create();
                        aes.Key = keyCopy;
                        try
                        {
                            aes.DecryptCbc(ciphertext, iv, padded, PaddingMode.None);
                        }
                        finally
                        {
                            aes.Clear();
                        }
                    }
                    finally
                    {
                        CryptographicOperations.ZeroMemory(keyCopy);
                    }
                }
                else
                {
                    var keyCopy = key.ToArray();
                    try
                    {
                        if (TripleDES.IsWeakKey(keyCopy))
                        {
                            throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Failed to decrypt SSIS payload; derived 3DES key is invalid.");
                        }
                        using var tdes = TripleDES.Create();
                        tdes.Key = keyCopy;
                        try
                        {
                            tdes.DecryptCbc(ciphertext, iv, padded, PaddingMode.None);
                        }
                        finally
                        {
                            tdes.Clear();
                        }
                    }
                    finally
                    {
                        CryptographicOperations.ZeroMemory(keyCopy);
                    }
                }
            }
            catch (CryptographicException)
            {
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Failed to decrypt SSIS payload; the password may be incorrect or the ciphertext is corrupted.");
            }

            var padLen = padded[^1];
            var invalidRange = (padLen < 1 || padLen > blockSize || padLen > padded.Length) ? 1 : 0;

            if (padding == SsisPaddingScheme.Pkcs7)
            {
                // Branchless constant-time validation over the entire last block.
                var lastBlockStart = padded.Length - blockSize;
                var effectivePad = invalidRange == 0 ? padLen : 1;
                var padStartInBlock = blockSize - effectivePad;
                var diff = invalidRange;
                for (var i = 0; i < blockSize; i++)
                {
                    // mask == -1 when i >= padStartInBlock, 0 when i < padStartInBlock
                    var mask = ~((i - padStartInBlock) >> 31);
                    diff |= (padded[lastBlockStart + i] ^ effectivePad) & mask;
                }
                if (diff != 0)
                {
                    throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Failed to decrypt SSIS payload; the password may be incorrect or the ciphertext is corrupted.");
                }
            }
            else if (invalidRange != 0)
            {
                throw new SsisCoreException(SsisCryptoErrorCodes.InvalidPassword, "Failed to decrypt SSIS payload; the password may be incorrect or the ciphertext is corrupted.");
            }

            var unpaddedLen = padded.Length - padLen;
            var result = new byte[unpaddedLen];
            padded.AsSpan(0, unpaddedLen).CopyTo(result);
            return result;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(padded);
        }
    }
}
