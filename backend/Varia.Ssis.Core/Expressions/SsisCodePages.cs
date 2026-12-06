using System.Text;

namespace Varia.Ssis.Core.Expressions;

/// <summary>
/// Registers <see cref="CodePagesEncodingProvider"/> once for cross-platform .NET execution so legacy SSIS
/// code pages (e.g. Windows-1252, Shift-JIS 932, GBK 936, Latin2 1250) resolve cleanly and unknown code pages
/// fail closed with a clear diagnostic.
/// </summary>
public static class SsisCodePages
{
    private static int _registered;

    /// <summary>Ensures <see cref="CodePagesEncodingProvider.Instance"/> is registered on this runtime.</summary>
    public static void EnsureRegistered()
    {
        if (Interlocked.Exchange(ref _registered, 1) == 0)
        {
            Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        }
    }

    /// <summary>Attempts to resolve a supported SSIS code page to a <see cref="Encoding"/>.</summary>
    public static bool TryGetEncoding(int codePage, out Encoding encoding)
    {
        EnsureRegistered();
        if (codePage <= 0 || codePage > 65535)
        {
            encoding = Encoding.UTF8;
            return false;
        }

        try
        {
            encoding = Encoding.GetEncoding(codePage);
            return true;
        }
        catch (ArgumentException)
        {
            encoding = Encoding.UTF8;
            return false;
        }
        catch (NotSupportedException)
        {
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

        var originalByteCount = encoding.GetByteCount(text);
        if (maxBytes <= 0)
        {
            return (string.Empty, originalByteCount, 0, originalByteCount > 0);
        }

        if (originalByteCount <= maxBytes)
        {
            var roundTripped = encoding.GetString(encoding.GetBytes(text));
            return (roundTripped, originalByteCount, originalByteCount, false);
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
