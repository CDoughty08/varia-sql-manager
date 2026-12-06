using System.Numerics;
using System.Security.Cryptography;
using System.Text;

namespace Varia.Ssis.Core.Plugins;

/// <summary>
/// Pure-managed RFC 8032 Ed25519 signature verifier (zero third-party NuGet dependencies)
/// used for optional publisher signature verification on <c>varia-plugin.json</c> manifests.
/// </summary>
public static class PluginSignatureVerifier
{
    // Field prime p = 2^255 - 19
    private static readonly BigInteger P = (BigInteger.One << 255) - 19;
    // Subgroup order L = 2^252 + 27742317777372353535851937790883648493
    private static readonly BigInteger L = (BigInteger.One << 252) + BigInteger.Parse("27742317777372353535851937790883648493");
    // Curve constant d = -121665 * inv(121666) mod p
    private static readonly BigInteger D = Mod(Mod(-121665, P) * ModInverse(121666, P), P);
    // sqrt(-1) mod p = 2^((p-1)/4) mod p
    private static readonly BigInteger SqrtM1 = BigInteger.ModPow(2, (P - 1) >> 2, P);

    // Base point B = (Bx, By) where By = 4 * inv(5) mod p and Bx is positive (even).
    private static readonly ExtPoint BasePoint = CreateBasePoint();

    /// <summary>
    /// Builds the deterministic UTF-8 signing payload for a <see cref="PluginManifest"/>
    /// (excludes the <c>signature</c> field itself).
    /// </summary>
    public static byte[] BuildCanonicalSigningPayload(PluginManifest manifest)
    {
        ArgumentNullException.ThrowIfNull(manifest);
        var sb = new StringBuilder(512);
        sb.Append("varia-ssis-plugin-v1\n");
        sb.Append("id=").Append(manifest.Id).Append('\n');
        sb.Append("version=").Append(manifest.Version).Append('\n');
        sb.Append("entryAssembly=").Append(manifest.EntryAssembly).Append('\n');
        sb.Append("supportedOs=").Append(string.Join(',', manifest.SupportedOs.OrderBy(s => s, StringComparer.OrdinalIgnoreCase))).Append('\n');
        sb.Append("creationNames=").Append(string.Join(',', manifest.CreationNames.OrderBy(s => s, StringComparer.OrdinalIgnoreCase))).Append('\n');
        foreach (var pair in manifest.Sha256.OrderBy(p => p.Key, StringComparer.Ordinal))
        {
            sb.Append("sha256:").Append(pair.Key).Append('=').Append(pair.Value.ToLowerInvariant()).Append('\n');
        }
        if (manifest.ExternalTools is { Count: > 0 })
        {
            foreach (var tool in manifest.ExternalTools.OrderBy(t => t.Name, StringComparer.Ordinal))
            {
                sb.Append("tool:").Append(tool.Name).Append('=').Append(tool.Command);
                if (!string.IsNullOrEmpty(tool.MinVersion))
                {
                    sb.Append('@').Append(tool.MinVersion);
                }
                sb.Append('\n');
            }
        }
        return Encoding.UTF8.GetBytes(sb.ToString());
    }

    /// <summary>
    /// Verifies an optional <see cref="PluginSignatureMetadata"/> block on a manifest against optional
    /// trusted publisher Ed25519 public keys.
    /// Returns <c>("unsigned", null)</c>, <c>("verified", null)</c>, or <c>("invalid", errorMessage)</c>.
    /// </summary>
    public static (string Status, string? Error) VerifyManifestSignature(
        PluginManifest manifest,
        IReadOnlyCollection<string>? trustedPublisherPublicKeysBase64 = null)
    {
        ArgumentNullException.ThrowIfNull(manifest);
        var requireTrustedKey = trustedPublisherPublicKeysBase64 is { Count: > 0 };

        if (manifest.Signature is null)
        {
            return requireTrustedKey
                ? ("invalid", "Plugin bundle is unsigned, but trusted publisher key verification is required.")
                : ("unsigned", null);
        }

        if (!string.Equals(manifest.Signature.Algorithm, "ed25519", StringComparison.OrdinalIgnoreCase))
        {
            return ("invalid", $"Unsupported signature algorithm '{manifest.Signature.Algorithm}'.");
        }

        byte[] publicKey;
        byte[] signature;
        try
        {
            publicKey = Convert.FromBase64String(manifest.Signature.PublicKeyBase64);
            signature = Convert.FromBase64String(manifest.Signature.SignatureBase64);
        }
        catch (FormatException)
        {
            return ("invalid", "Plugin signature or public key is not valid Base64.");
        }

        if (publicKey.Length != 32 || signature.Length != 64)
        {
            return ("invalid", "Ed25519 public key must be 32 bytes and signature must be 64 bytes.");
        }

        if (requireTrustedKey)
        {
            var matched = false;
            foreach (var allowedB64 in trustedPublisherPublicKeysBase64!)
            {
                try
                {
                    var allowedBytes = Convert.FromBase64String(allowedB64.Trim());
                    if (allowedBytes.Length == 32 && CryptographicOperations.FixedTimeEquals(allowedBytes, publicKey))
                    {
                        matched = true;
                        break;
                    }
                }
                catch (FormatException)
                {
                    // Ignore malformed allowlist entries.
                }
            }
            if (!matched)
            {
                return ("invalid", "Plugin publisher public key is not in the trusted publisher key allowlist.");
            }
        }

        var payload = BuildCanonicalSigningPayload(manifest);
        if (!VerifyEd25519(publicKey, payload, signature))
        {
            return ("invalid", "Ed25519 signature verification failed for varia-plugin.json.");
        }

        return ("verified", null);
    }

    /// <summary>
    /// RFC 8032 §5.1.7 Ed25519 signature verification over raw 32-byte public key and 64-byte signature.
    /// </summary>
    public static bool VerifyEd25519(ReadOnlySpan<byte> publicKey, ReadOnlySpan<byte> message, ReadOnlySpan<byte> signature)
    {
        if (publicKey.Length != 32 || signature.Length != 64)
        {
            return false;
        }

        if (!TryDecodePoint(publicKey, out var pointA))
        {
            return false;
        }

        var rBytes = signature[..32];
        var sBytes = signature[32..64];

        if (!TryDecodePoint(rBytes, out var pointR))
        {
            return false;
        }

        var s = FromLittleEndianUnsigned(sBytes);
        if (s >= L)
        {
            return false;
        }

        // k = SHA-512(R || A || M) mod L
        var hashInput = new byte[64 + message.Length];
        rBytes.CopyTo(hashInput.AsSpan(0, 32));
        publicKey.CopyTo(hashInput.AsSpan(32, 32));
        message.CopyTo(hashInput.AsSpan(64));
        var kDigest = SHA512.HashData(hashInput);
        var k = Mod(FromLittleEndianUnsigned(kDigest), L);

        // Verify [S]B == R + [k]A
        var lhs = ScalarMultiply(BasePoint, s);
        var rhs = PointAdd(pointR, ScalarMultiply(pointA, k));
        return PointsEqual(lhs, rhs);
    }

    /// <summary>
    /// Derives the 32-byte Ed25519 public key from a 32-byte private seed (RFC 8032 §5.1.5).
    /// </summary>
    public static byte[] DeriveEd25519PublicKey(ReadOnlySpan<byte> seed32)
    {
        if (seed32.Length != 32)
        {
            throw new ArgumentException("Ed25519 seed must be exactly 32 bytes.", nameof(seed32));
        }

        var h = SHA512.HashData(seed32);
        var a = ClampScalar(h.AsSpan(0, 32));
        var pubPoint = ScalarMultiply(BasePoint, a);
        return EncodePoint(pubPoint);
    }

    /// <summary>
    /// Signs a message with a 32-byte Ed25519 private seed (RFC 8032 §5.1.6).
    /// </summary>
    public static byte[] SignEd25519(ReadOnlySpan<byte> seed32, ReadOnlySpan<byte> message)
    {
        if (seed32.Length != 32)
        {
            throw new ArgumentException("Ed25519 seed must be exactly 32 bytes.", nameof(seed32));
        }

        var h = SHA512.HashData(seed32);
        var a = ClampScalar(h.AsSpan(0, 32));
        var prefix = h.AsSpan(32, 32);
        var pubBytes = EncodePoint(ScalarMultiply(BasePoint, a));

        var rInput = new byte[32 + message.Length];
        prefix.CopyTo(rInput.AsSpan(0, 32));
        message.CopyTo(rInput.AsSpan(32));
        var r = Mod(FromLittleEndianUnsigned(SHA512.HashData(rInput)), L);
        var rBytes = EncodePoint(ScalarMultiply(BasePoint, r));

        var kInput = new byte[64 + message.Length];
        rBytes.CopyTo(kInput.AsSpan(0, 32));
        pubBytes.CopyTo(kInput.AsSpan(32, 32));
        message.CopyTo(kInput.AsSpan(64));
        var k = Mod(FromLittleEndianUnsigned(SHA512.HashData(kInput)), L);

        var s = Mod(r + k * a, L);
        var sig = new byte[64];
        rBytes.CopyTo(sig, 0);
        ToLittleEndian32(s, sig.AsSpan(32, 32));
        return sig;
    }

    private static BigInteger ClampScalar(ReadOnlySpan<byte> raw32)
    {
        Span<byte> buf = stackalloc byte[32];
        raw32.CopyTo(buf);
        buf[0] &= 248;
        buf[31] &= 127;
        buf[31] |= 64;
        return FromLittleEndianUnsigned(buf);
    }

    private readonly record struct ExtPoint(BigInteger X, BigInteger Y, BigInteger Z, BigInteger T)
    {
        public static readonly ExtPoint Neutral = new(BigInteger.Zero, BigInteger.One, BigInteger.One, BigInteger.Zero);
    }

    private static ExtPoint CreateBasePoint()
    {
        var y = Mod(4 * ModInverse(5, P), P);
        var x = RecoverX(y, signBit: 0) ?? throw new InvalidOperationException("Invalid Ed25519 base point.");
        return new ExtPoint(x, y, BigInteger.One, Mod(x * y, P));
    }

    private static BigInteger? RecoverX(BigInteger y, int signBit)
    {
        if (y >= P) return null;
        var y2 = Mod(y * y, P);
        var u = Mod(y2 - 1, P);
        var v = Mod(D * y2 + 1, P);
        var x2 = Mod(u * ModInverse(v, P), P);
        if (x2.IsZero)
        {
            return signBit != 0 ? null : BigInteger.Zero;
        }
        var x = BigInteger.ModPow(x2, (P + 3) >> 3, P);
        if (Mod(x * x - x2, P) != BigInteger.Zero)
        {
            x = Mod(x * SqrtM1, P);
        }
        if (Mod(x * x - x2, P) != BigInteger.Zero)
        {
            return null;
        }
        if ((int)(x & 1) != signBit)
        {
            x = P - x;
        }
        return x;
    }

    private static bool TryDecodePoint(ReadOnlySpan<byte> encoded, out ExtPoint point)
    {
        point = ExtPoint.Neutral;
        if (encoded.Length != 32) return false;
        Span<byte> copy = stackalloc byte[32];
        encoded.CopyTo(copy);
        var signBit = (copy[31] >> 7) & 1;
        copy[31] &= 0x7F;
        var y = FromLittleEndianUnsigned(copy);
        var x = RecoverX(y, signBit);
        if (x is null) return false;
        point = new ExtPoint(x.Value, y, BigInteger.One, Mod(x.Value * y, P));
        return true;
    }

    private static byte[] EncodePoint(ExtPoint pt)
    {
        var zInv = ModInverse(pt.Z, P);
        var x = Mod(pt.X * zInv, P);
        var y = Mod(pt.Y * zInv, P);
        var bytes = new byte[32];
        ToLittleEndian32(y, bytes);
        if (!x.IsEven)
        {
            bytes[31] |= 0x80;
        }
        return bytes;
    }

    private static ExtPoint PointAdd(ExtPoint p1, ExtPoint p2)
    {
        var a = Mod((p1.Y - p1.X) * (p2.Y - p2.X), P);
        var b = Mod((p1.Y + p1.X) * (p2.Y + p2.X), P);
        var c = Mod(2 * p1.T * p2.T * D, P);
        var d = Mod(2 * p1.Z * p2.Z, P);
        var e = Mod(b - a, P);
        var f = Mod(d - c, P);
        var g = Mod(d + c, P);
        var h = Mod(b + a, P);
        return new ExtPoint(
            Mod(e * f, P),
            Mod(g * h, P),
            Mod(f * g, P),
            Mod(e * h, P));
    }

    private static ExtPoint ScalarMultiply(ExtPoint pt, BigInteger scalar)
    {
        var result = ExtPoint.Neutral;
        var addend = pt;
        var s = scalar;
        while (s > BigInteger.Zero)
        {
            if (!s.IsEven)
            {
                result = PointAdd(result, addend);
            }
            addend = PointAdd(addend, addend);
            s >>= 1;
        }
        return result;
    }

    private static bool PointsEqual(ExtPoint p1, ExtPoint p2)
    {
        var xEq = Mod(p1.X * p2.Z - p2.X * p1.Z, P).IsZero;
        var yEq = Mod(p1.Y * p2.Z - p2.Y * p1.Z, P).IsZero;
        return xEq && yEq;
    }

    private static BigInteger FromLittleEndianUnsigned(ReadOnlySpan<byte> bytes) =>
        new(bytes, isUnsigned: true, isBigEndian: false);

    private static void ToLittleEndian32(BigInteger value, Span<byte> dest)
    {
        dest.Clear();
        var raw = value.ToByteArray(isUnsigned: true, isBigEndian: false);
        var len = Math.Min(raw.Length, 32);
        raw.AsSpan(0, len).CopyTo(dest);
    }

    private static BigInteger Mod(BigInteger value, BigInteger modulus)
    {
        var r = value % modulus;
        return r.Sign < 0 ? r + modulus : r;
    }

    private static BigInteger ModInverse(BigInteger value, BigInteger modulus) =>
        BigInteger.ModPow(Mod(value, modulus), modulus - 2, modulus);
}
