using System.Buffers;
using System.Collections.Concurrent;
using System.Text;

namespace Varia.Ssis.Core.Expressions;

/// <summary>
/// Registers <see cref="CodePagesEncodingProvider"/> once for cross-platform .NET execution so legacy SSIS
/// code pages (e.g. Windows-1252, Shift-JIS 932, GBK 936, Latin2 1250) resolve cleanly and unknown code pages
/// fail closed with a clear diagnostic.
/// </summary>
public static class SsisCodePages
{
    private static readonly object RegistrationLock = new();
    private static int _registered;
    private static Encoding? _cp1252;
    private static readonly ConcurrentDictionary<int, Encoding?> EncodingCache = new();

    /// <summary>Ensures <see cref="CodePagesEncodingProvider.Instance"/> is registered on this runtime.</summary>
    public static void EnsureRegistered()
    {
        if (Volatile.Read(ref _registered) != 0) return;
        lock (RegistrationLock)
        {
            if (_registered != 0) return;
            Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
            Volatile.Write(ref _registered, 1);
        }
    }

    /// <summary>Attempts to resolve a supported SSIS code page to a <see cref="Encoding"/>.</summary>
    public static bool TryGetEncoding(int codePage, out Encoding encoding)
    {
        if (codePage == 65001)
        {
            encoding = Encoding.UTF8;
            return true;
        }
        if (codePage == 1252)
        {
            var cached1252 = _cp1252;
            if (cached1252 is not null)
            {
                encoding = cached1252;
                return true;
            }
            EnsureRegistered();
            cached1252 = Encoding.GetEncoding(1252);
            _cp1252 = cached1252;
            encoding = cached1252;
            return true;
        }

        if (codePage <= 0 || codePage > 65535)
        {
            encoding = Encoding.UTF8;
            return false;
        }

        if (EncodingCache.TryGetValue(codePage, out var cached))
        {
            if (cached is not null)
            {
                encoding = cached;
                return true;
            }
            encoding = Encoding.UTF8;
            return false;
        }

        EnsureRegistered();
        try
        {
            var resolved = Encoding.GetEncoding(codePage);
            EncodingCache[codePage] = resolved;
            encoding = resolved;
            return true;
        }
        catch (ArgumentException)
        {
            EncodingCache[codePage] = null;
            encoding = Encoding.UTF8;
            return false;
        }
        catch (NotSupportedException)
        {
            EncodingCache[codePage] = null;
            encoding = Encoding.UTF8;
            return false;
        }
    }

    /// <summary>
    /// Resolves a supported SSIS code page or throws <see cref="SsisCoreException"/> fail-closed on unknown code pages.
    /// </summary>
    public static Encoding GetEncoding(int codePage)
    {
        if (TryGetEncoding(codePage, out var encoding))
        {
            return encoding;
        }

        throw new SsisCoreException(
            SsisErrorCodes.InvalidFormat,
            $"Unsupported or unknown SSIS code page '{codePage}'. Verify that the code page identifier is valid.");
    }

    private static bool HasUnpairedSurrogate(ReadOnlySpan<char> span)
    {
        for (var i = 0; i < span.Length; i++)
        {
            var c = span[i];
            if (!char.IsSurrogate(c)) continue;
            if (char.IsHighSurrogate(c) && i + 1 < span.Length && char.IsLowSurrogate(span[i + 1]))
            {
                i++;
                continue;
            }
            return true;
        }
        return false;
    }

    private static bool IsAsciiCompatibleCodePage(int codePage) => codePage is
        1252 or 65001 or 20127 or 28591 or 1250 or 1251 or 1253 or 1254 or 1255 or 1256 or 1257 or 1258
        or 437 or 850 or 932 or 936 or 949 or 950;

    /// <summary>
    /// Truncates <paramref name="text"/> so its encoded representation in <paramref name="encoding"/> does not exceed
    /// <paramref name="maxBytes"/> bytes without splitting multi-byte characters or surrogate pairs.
    /// </summary>
    public static (string Result, int OriginalByteCount, int FinalByteCount, bool Truncated) TruncateToCodePageBytes(
        string text,
        Encoding encoding,
        int maxBytes)
    {
        ArgumentNullException.ThrowIfNull(text);
        ArgumentNullException.ThrowIfNull(encoding);

        if (text.Length == 0)
        {
            return (string.Empty, 0, 0, false);
        }

        // SIMD zero-allocation fast path for pure ASCII text on ASCII-compatible codepages (99%+ of real DT_STR data).
        if (IsAsciiCompatibleCodePage(encoding.CodePage) && Ascii.IsValid(text))
        {
            if (maxBytes <= 0)
            {
                return (string.Empty, text.Length, 0, true);
            }
            if (text.Length <= maxBytes)
            {
                return (text, text.Length, text.Length, false);
            }
            return (text[..maxBytes], text.Length, maxBytes, true);
        }

        var originalByteCount = encoding.GetByteCount(text);
        if (maxBytes <= 0)
        {
            return (string.Empty, originalByteCount, 0, originalByteCount > 0);
        }

        if (originalByteCount <= maxBytes)
        {
            if (encoding.CodePage == 65001 && !HasUnpairedSurrogate(text.AsSpan()))
            {
                return (text, originalByteCount, originalByteCount, false);
            }
            // Round-trip non-ASCII text through target code page using stackalloc/ArrayPool to avoid byte[] heap churn.
            if (originalByteCount <= 256)
            {
                Span<byte> buf = stackalloc byte[originalByteCount];
                var written = encoding.GetBytes(text, buf);
                var roundTripped = encoding.GetString(buf[..written]);
                return (roundTripped, originalByteCount, originalByteCount, false);
            }
            var rented = ArrayPool<byte>.Shared.Rent(originalByteCount);
            try
            {
                var written = encoding.GetBytes(text, rented);
                var roundTripped = encoding.GetString(rented, 0, written);
                return (roundTripped, originalByteCount, originalByteCount, false);
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(rented);
            }
        }

        // Binary-search the longest character prefix whose encoded byte count <= maxBytes,
        // avoiding splitting a UTF-16 surrogate pair.
        var low = 0;
        var high = text.Length;
        while (low < high)
        {
            var mid = (low + high + 1) / 2;
            var candidateLen = mid;
            if (candidateLen > 0 && candidateLen < text.Length && char.IsHighSurrogate(text[candidateLen - 1]))
            {
                candidateLen--;
            }

            if (encoding.GetByteCount(text.AsSpan(0, candidateLen)) <= maxBytes)
            {
                low = mid;
            }
            else
            {
                high = mid - 1;
            }
        }

        if (low > 0 && low < text.Length && char.IsHighSurrogate(text[low - 1]))
        {
            low--;
        }

        var prefix = text[..low];
        var bytes = encoding.GetBytes(prefix);
        return (encoding.GetString(bytes), originalByteCount, bytes.Length, true);
    }
}
