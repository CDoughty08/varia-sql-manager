using System.Buffers;
using System.Numerics;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.Intrinsics;
using System.Text;
using System.Text.RegularExpressions;

namespace Varia.Backend.Search;

/// <summary>
/// Fast UTF-8 byte pre-filter run before UTF-16 transcoding during cold on-disk scans (docs/index-tiering-plan.md,
/// Searching cold parts: A byte pre-filter before UTF-16). Always conservative ("maybe"): never drops a block that
/// <see cref="SearchMatcher"/> could match.
/// <para>
/// Uses the longest dot- and wildcard-free ASCII run of at least 3 characters (for Definitions, dots are literal; for
/// Names and Children, dots split runs as <see cref="SearchMatcher"/>'s hint does). In pure-ASCII blocks (tested with
/// vectorised <c>ContainsAnyInRange(0x80, 0xFF)</c>), checks the entire run with an ASCII case-insensitive scan. In
/// blocks containing non-ASCII bytes, splits only on ASCII letters that have a non-ASCII case partner under the search's
/// comparison (<see cref="StringComparison.OrdinalIgnoreCase"/> for plain searches, <see cref="RegexOptions.IgnoreCase"/>
/// for regular expressions, e.g. <c>s</c>/<c>ſ</c> and <c>k</c>/<c>K</c>). Raw UTF-16 texts, runs under 3 characters,
/// fuzzy name searches, and literal-free regular expressions bypass the pre-filter.
/// </para>
/// </summary>
internal sealed class ColdSearchPreFilter
{
    public const int MinRunLength = 3;

    private static readonly bool[] PlainNonAsciiPartners = BuildPartners(regex: false);
    private static readonly bool[] RegexNonAsciiPartners = BuildPartners(regex: true);

    private readonly byte[] fullLower;
    private readonly byte[] fullExact;
    private readonly byte[] nonAsciiSafeLower;
    private readonly int fullAnchor1;
    private readonly int fullAnchor2;
    private readonly int safeAnchor1;
    private readonly int safeAnchor2;
    private readonly bool safeDiffersFromFull;
    private readonly string fullText;
    private readonly string safeText;
    private readonly bool caseSensitive;
    private readonly bool isRegex;

    /// <summary>Inactive (always answers "maybe") pre-filter for bypassed searches.</summary>
    public static readonly ColdSearchPreFilter Bypass = new("", "", false, false);

    private ColdSearchPreFilter(string fullRun, string safeRun, bool caseSensitive, bool isRegex)
    {
        fullText = fullRun;
        safeText = safeRun;
        this.caseSensitive = caseSensitive;
        this.isRegex = isRegex;
        Active = fullRun.Length >= MinRunLength;
        if (!Active)
        {
            fullExact = [];
            fullLower = [];
            nonAsciiSafeLower = [];
            return;
        }
        fullExact = Encoding.ASCII.GetBytes(fullRun);
        fullLower = ToAsciiLower(fullExact);
        (fullAnchor1, fullAnchor2) = PickAnchors(fullLower);
        safeDiffersFromFull = !caseSensitive && safeRun.Length != fullRun.Length;
        if (safeRun.Length >= MinRunLength)
        {
            nonAsciiSafeLower = ToAsciiLower(Encoding.ASCII.GetBytes(safeRun));
            (safeAnchor1, safeAnchor2) = PickAnchors(nonAsciiSafeLower);
        }
        else
        {
            nonAsciiSafeLower = [];
        }
    }

    /// <summary>Whether the pre-filter can reject UTF-8 blocks (false when bypassed).</summary>
    public bool Active { get; }

    /// <summary>The extracted ASCII run (for diagnostics and equivalence tests).</summary>
    internal string FullRun => fullText;

    /// <summary>The extracted non-ASCII-block-safe sub-run (for diagnostics and equivalence tests).</summary>
    internal string NonAsciiSafeRun => safeText;

    /// <summary>Whether non-ASCII partner lookup treats <paramref name="c"/> as having a non-ASCII case partner.</summary>
    internal static bool HasNonAsciiCasePartner(char c, bool regex) =>
        c < 128 && (regex ? RegexNonAsciiPartners[c] : PlainNonAsciiPartners[c]);

    /// <summary>Creates pre-filters for a cold scan: one for Names/Children (dot-free, bypassed when Fuzzy) and one for Definitions.</summary>
    public static (ColdSearchPreFilter Names, ColdSearchPreFilter Definitions) Create(SearchQuery query)
    {
        var defs = CreateFor(query, splitDots: false, allowFuzzyBypass: false);
        var names = CreateFor(query, splitDots: true, allowFuzzyBypass: true);
        return (names, defs);
    }

    internal static ColdSearchPreFilter CreateFor(SearchQuery query, bool splitDots, bool allowFuzzyBypass)
    {
        if (allowFuzzyBypass && query.Fuzzy && !query.Regex) return Bypass;
        if (string.IsNullOrEmpty(query.Text)) return Bypass;

        string bestRun;
        bool effectiveCaseSensitive;
        bool usesRegex;
        if (!query.Regex)
        {
            var literal = query.WholeWord ? query.Text : query.Text.Trim('*');
            bestRun = LongestAsciiRun(literal, splitDots, splitWildcards: true);
            effectiveCaseSensitive = query.CaseSensitive;
            // SearchMatcher compiles plain wildcard patterns (* or ?) to RegexOptions.IgnoreCase, which matches non-ASCII case partners (ſ, K).
            usesRegex = query.Text.IndexOfAny(['*', '?']) >= 0;
        }
        else
        {
            var extracted = ExtractRequiredRegexAsciiRun(query.Text, query.CaseSensitive, splitDots);
            if (extracted is null) return Bypass;
            (bestRun, effectiveCaseSensitive) = extracted.Value;
            usesRegex = true;
        }

        if (bestRun.Length < MinRunLength) return Bypass;
        var safeRun = effectiveCaseSensitive ? bestRun : LongestSafeRun(bestRun, usesRegex);
        return new ColdSearchPreFilter(bestRun, safeRun, effectiveCaseSensitive, usesRegex);
    }

    /// <summary>Answers whether <paramref name="utf8"/> may contain a match. Returns false only when guaranteed no match exists.</summary>
    public bool MayMatchUtf8(ReadOnlySpan<byte> utf8)
    {
        if (!Active) return true;
        if (utf8.Length < fullExact.Length) return false;
        if (caseSensitive) return utf8.IndexOf(fullExact) >= 0;

        // Fast path: check full ASCII run first (SIMD two-byte anchor scan).
        if (ContainsAsciiIgnoreCase(utf8, fullLower, fullAnchor1, fullAnchor2)) return true;
        // If no character in fullRun has a non-ASCII case partner under this search's comparison (always true for plain OrdinalIgnoreCase!),
        // a miss on fullRun guarantees no match even in blocks containing non-ASCII bytes.
        if (!safeDiffersFromFull) return false;

        // Only when fullRun had a regex non-ASCII case partner (e.g. s/ſ or k/K) do we check for non-ASCII bytes.
        if (!utf8.ContainsAnyInRange((byte)0x80, (byte)0xFF)) return false;
        if (nonAsciiSafeLower.Length < MinRunLength) return true;
        return ContainsAsciiIgnoreCase(utf8, nonAsciiSafeLower, safeAnchor1, safeAnchor2);
    }

    /// <summary>Answers whether a UTF-16 string (such as a unit's database name or a parent entry's name/schema) may satisfy this pre-filter.</summary>
    public bool MatchesString(string? value)
    {
        if (!Active || string.IsNullOrEmpty(value)) return !Active;
        if (caseSensitive) return value.Contains(fullText, StringComparison.Ordinal);
        if (value.Contains(fullText, StringComparison.OrdinalIgnoreCase)) return true;
        if (!safeDiffersFromFull || !HasNonAscii(value)) return false;
        if (safeText.Length < MinRunLength) return true;
        return value.Contains(safeText, StringComparison.OrdinalIgnoreCase);
    }

    private static bool HasNonAscii(string value)
    {
        foreach (var c in value)
            if (c >= 0x80) return true;
        return false;
    }

    /// <summary>Picks two distinct byte positions in <paramref name="needleLower"/>, preferring rarer ASCII bytes to minimize false SIMD hits.</summary>
    private static (int First, int Second) PickAnchors(byte[] needleLower)
    {
        static int FrequencyRank(byte b) => b switch
        {
            (byte)'e' or (byte)'t' or (byte)'a' or (byte)'o' or (byte)'i' or (byte)'n' or (byte)'s' or (byte)'r' or (byte)' ' or (byte)'_' => 3,
            (byte)'l' or (byte)'d' or (byte)'c' or (byte)'u' or (byte)'m' or (byte)'p' or (byte)'f' or (byte)'g' or (byte)'h' => 2,
            (byte)'b' or (byte)'y' or (byte)'w' or (byte)'v' or (byte)'k' => 1,
            _ => 0 // Rare letters (q, x, z, j), digits, punctuation
        };
        var best1 = 0;
        var rank1 = FrequencyRank(needleLower[0]);
        for (var i = 1; i < needleLower.Length; i++)
        {
            var r = FrequencyRank(needleLower[i]);
            if (r < rank1) { rank1 = r; best1 = i; }
        }
        var best2 = best1 == needleLower.Length - 1 ? 0 : needleLower.Length - 1;
        var rank2 = FrequencyRank(needleLower[best2]);
        for (var i = 0; i < needleLower.Length; i++)
        {
            if (i == best1) continue;
            var r = FrequencyRank(needleLower[i]);
            if (r < rank2) { rank2 = r; best2 = i; }
        }
        return (best1, best2);
    }

    [MethodImpl(MethodImplOptions.AggressiveOptimization)]
    private static bool ContainsAsciiIgnoreCase(ReadOnlySpan<byte> haystack, byte[] needleLower, int anchor1, int anchor2)
    {
        var needleLen = needleLower.Length;
        var limit = haystack.Length - needleLen;
        if (limit < 0) return false;

        var b1 = needleLower[anchor1];
        var b2 = needleLower[anchor2];
        var isAlpha1 = (uint)(b1 - 'a') <= ('z' - 'a');
        var isAlpha2 = (uint)(b2 - 'a') <= ('z' - 'a');

        ref var hayRef = ref MemoryMarshal.GetReference(haystack);
        var pos = 0;

        if (Vector256.IsHardwareAccelerated && limit >= Vector256<byte>.Count)
        {
            var vMask = Vector256.Create((byte)0x20);
            var vB1 = Vector256.Create(b1);
            var vB2 = Vector256.Create(b2);
            var vecLimit = limit - Vector256<byte>.Count + 1;

            while (pos <= vecLimit)
            {
                var chunk1 = Vector256.LoadUnsafe(ref Unsafe.Add(ref hayRef, pos + anchor1));
                var eq1 = isAlpha1 ? Vector256.Equals(chunk1 | vMask, vB1) : Vector256.Equals(chunk1, vB1);
                var chunk2 = Vector256.LoadUnsafe(ref Unsafe.Add(ref hayRef, pos + anchor2));
                var eq2 = isAlpha2 ? Vector256.Equals(chunk2 | vMask, vB2) : Vector256.Equals(chunk2, vB2);
                var mask = (eq1 & eq2).ExtractMostSignificantBits();
                while (mask != 0)
                {
                    var bit = BitOperations.TrailingZeroCount(mask);
                    if (MatchesAt(ref hayRef, pos + bit, needleLower)) return true;
                    mask &= mask - 1;
                }
                pos += Vector256<byte>.Count;
            }
        }
        else if (Vector128.IsHardwareAccelerated && limit >= Vector128<byte>.Count)
        {
            var vMask = Vector128.Create((byte)0x20);
            var vB1 = Vector128.Create(b1);
            var vB2 = Vector128.Create(b2);
            var vecLimit = limit - Vector128<byte>.Count + 1;

            while (pos <= vecLimit)
            {
                var chunk1 = Vector128.LoadUnsafe(ref Unsafe.Add(ref hayRef, pos + anchor1));
                var eq1 = isAlpha1 ? Vector128.Equals(chunk1 | vMask, vB1) : Vector128.Equals(chunk1, vB1);
                var chunk2 = Vector128.LoadUnsafe(ref Unsafe.Add(ref hayRef, pos + anchor2));
                var eq2 = isAlpha2 ? Vector128.Equals(chunk2 | vMask, vB2) : Vector128.Equals(chunk2, vB2);
                var mask = (eq1 & eq2).ExtractMostSignificantBits();
                while (mask != 0)
                {
                    var bit = BitOperations.TrailingZeroCount(mask);
                    if (MatchesAt(ref hayRef, pos + bit, needleLower)) return true;
                    mask &= mask - 1;
                }
                pos += Vector128<byte>.Count;
            }
        }

        // Scalar tail for the remaining < 32 bytes.
        var (a1Low, a1Up) = CasePair(b1);
        while (pos <= limit)
        {
            var remaining = haystack.Slice(pos + anchor1, limit - pos + 1);
            var hit = isAlpha1 ? remaining.IndexOfAny(a1Low, a1Up) : remaining.IndexOf(a1Low);
            if (hit < 0) return false;
            var candidate = pos + hit;
            if (MatchesAt(ref hayRef, candidate, needleLower)) return true;
            pos = candidate + 1;
        }
        return false;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private static bool MatchesAt(ref byte hayRef, int pos, byte[] needleLower)
    {
        for (var i = 0; i < needleLower.Length; i++)
        {
            var nb = needleLower[i];
            var hb = Unsafe.Add(ref hayRef, pos + i);
            if ((uint)(nb - 'a') <= ('z' - 'a'))
            {
                if ((hb | 0x20) != nb) return false;
            }
            else if (hb != nb)
            {
                return false;
            }
        }
        return true;
    }

    private static byte[] ToAsciiLower(byte[] bytes)
    {
        var lower = new byte[bytes.Length];
        for (var i = 0; i < bytes.Length; i++)
        {
            var b = bytes[i];
            lower[i] = b is >= (byte)'A' and <= (byte)'Z' ? (byte)(b | 0x20) : b;
        }
        return lower;
    }

    private static (byte Lower, byte Upper) CasePair(byte b)
    {
        if (b is >= (byte)'A' and <= (byte)'Z') return ((byte)(b | 0x20), b);
        if (b is >= (byte)'a' and <= (byte)'z') return (b, (byte)(b & ~0x20));
        return (b, b);
    }

    private static string LongestAsciiRun(string text, bool splitDots, bool splitWildcards)
    {
        var bestStart = 0;
        var bestLen = 0;
        var curStart = 0;
        for (var i = 0; i <= text.Length; i++)
        {
            var ok = i < text.Length && text[i] < 0x80 && (!splitDots || text[i] != '.') && (!splitWildcards || text[i] is not ('*' or '?'));
            if (!ok)
            {
                var len = i - curStart;
                if (len > bestLen) { bestStart = curStart; bestLen = len; }
                curStart = i + 1;
            }
        }
        return bestLen >= MinRunLength ? text.Substring(bestStart, bestLen) : "";
    }

    private static string LongestSafeRun(string asciiRun, bool regex)
    {
        var partners = regex ? RegexNonAsciiPartners : PlainNonAsciiPartners;
        var bestStart = 0;
        var bestLen = 0;
        var curStart = 0;
        for (var i = 0; i <= asciiRun.Length; i++)
        {
            var ok = i < asciiRun.Length && !partners[asciiRun[i]];
            if (!ok)
            {
                var len = i - curStart;
                if (len > bestLen) { bestStart = curStart; bestLen = len; }
                curStart = i + 1;
            }
        }
        return bestLen >= MinRunLength ? asciiRun.Substring(bestStart, bestLen) : "";
    }

    /// <summary>
    /// Computes which ASCII characters (0..127) have any non-ASCII BMP case partner under the exact .NET runtime
    /// comparison used by <see cref="SearchMatcher"/>.
    /// </summary>
    private static bool[] BuildPartners(bool regex)
    {
        var table = new bool[128];
        if (!regex)
        {
            Span<char> a = stackalloc char[1];
            Span<char> b = stackalloc char[1];
            for (var c = 0x0080; c <= 0xFFFF; c++)
            {
                b[0] = (char)c;
                for (var ascii = 0; ascii < 128; ascii++)
                {
                    if (table[ascii]) continue;
                    a[0] = (char)ascii;
                    if (a.Equals(b, StringComparison.OrdinalIgnoreCase)) table[ascii] = true;
                }
            }
        }
        else
        {
            var options = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking;
            var allNonAscii = new char[0xFFFF - 0x0080 + 1];
            for (var i = 0; i < allNonAscii.Length; i++) allNonAscii[i] = (char)(0x0080 + i);
            var haystack = new string(allNonAscii);
            for (var ascii = 0; ascii < 128; ascii++)
            {
                if (!char.IsLetter((char)ascii)) continue;
                var rx = new Regex(Regex.Escape(((char)ascii).ToString()), options);
                if (rx.IsMatch(haystack)) table[ascii] = true;
            }
        }
        return table;
    }

    // ---- Sound required-literal extraction for regular expressions ----

    private static (string Run, bool CaseSensitive)? ExtractRequiredRegexAsciiRun(string pattern, bool defaultCaseSensitive, bool splitDots)
    {
        // Conservatively bypass if IgnorePatternWhitespace (?x) may be enabled anywhere, as whitespace/comments alter token meaning.
        if (MayEnableIgnoreWhitespace(pattern)) return null;

        var runs = new List<(string Text, bool CaseSensitive)>();
        var pos = 0;
        var caseSensitive = defaultCaseSensitive;
        if (!ParseSequence(pattern, ref pos, stopAtCloseParen: false, ref caseSensitive, splitDots, runs)) return null;

        string best = "";
        var bestCs = defaultCaseSensitive;
        foreach (var (text, cs) in runs)
        {
            if (text.Length > best.Length || (text.Length == best.Length && cs && !bestCs))
            {
                best = text;
                bestCs = cs;
            }
        }
        return best.Length >= MinRunLength ? (best, bestCs) : null;
    }

    private static bool MayEnableIgnoreWhitespace(string pattern)
    {
        for (var i = 0; i + 2 < pattern.Length; i++)
        {
            if (pattern[i] == '\\')
            {
                // \cX consumes a third character (e.g. \c\(?x) starts an inline option right after \c\); bypass conservatively.
                if (i + 1 < pattern.Length && pattern[i + 1] == 'c') return true;
                i++;
                continue;
            }
            if (pattern[i] == '(' && pattern[i + 1] == '?')
            {
                var off = false;
                for (var j = i + 2; j < pattern.Length && pattern[j] is 'i' or 'm' or 'n' or 's' or 'x' or '-'; j++)
                {
                    if (pattern[j] == '-') off = true;
                    else if (!off && pattern[j] == 'x') return true;
                }
            }
        }
        return false;
    }

    private static bool ParseSequence(string pattern, ref int pos, bool stopAtCloseParen, ref bool caseSensitive, bool splitDots, List<(string Text, bool CaseSensitive)> runs)
    {
        var cs = caseSensitive;
        var current = new StringBuilder();
        var currentCs = cs;
        var hasTopLevelAlt = false;
        var branchRuns = new List<(string Text, bool CaseSensitive)>();

        void Flush()
        {
            if (current.Length >= MinRunLength) branchRuns.Add((current.ToString(), currentCs));
            current.Clear();
            currentCs = cs;
        }

        var sawCloseParen = false;
        while (pos < pattern.Length)
        {
            var ch = pattern[pos];
            if (ch == ')' && stopAtCloseParen)
            {
                pos++;
                sawCloseParen = true;
                break;
            }
            if (ch == '|')
            {
                Flush();
                hasTopLevelAlt = true;
                branchRuns.Clear();
                pos++;
                continue;
            }
            if (ch == '(')
            {
                pos++;
                if (pos < pattern.Length && pattern[pos] == '?')
                {
                    pos++;
                    if (pos >= pattern.Length) return false;
                    // Inline options (?imnsx-imnsx) or (?imnsx-imnsx:...)
                    if (pattern[pos] is 'i' or 'm' or 'n' or 's' or 'x' or '-')
                    {
                        var scopedCs = cs;
                        var off = false;
                        while (pos < pattern.Length && pattern[pos] is 'i' or 'm' or 'n' or 's' or 'x' or '-')
                        {
                            if (pattern[pos] == '-') off = true;
                            else if (!off && pattern[pos] == 'x') return false;
                            else if (pattern[pos] == 'i') scopedCs = off;
                            pos++;
                        }
                        if (pos < pattern.Length && pattern[pos] == ')')
                        {
                            // Mode change for the rest of this sequence.
                            if (scopedCs != cs)
                            {
                                Flush();
                                cs = scopedCs;
                                currentCs = cs;
                            }
                            pos++;
                            continue;
                        }
                        if (pos < pattern.Length && pattern[pos] == ':')
                        {
                            pos++;
                            if (!ParseGroupBody(pattern, ref pos, scopedCs, splitDots, ref current, ref currentCs, cs, Flush, branchRuns))
                                return false;
                            continue;
                        }
                        // Unrecognised (?...) construct: skip to matching ')' conservatively.
                        Flush();
                        if (!SkipToCloseParen(pattern, ref pos)) return false;
                        ConsumeQuantifier(pattern, ref pos);
                        continue;
                    }
                    if (pattern[pos] == ':')
                    {
                        pos++;
                        if (!ParseGroupBody(pattern, ref pos, cs, splitDots, ref current, ref currentCs, cs, Flush, branchRuns))
                            return false;
                        continue;
                    }
                    if (pattern[pos] == '<' && pos + 1 < pattern.Length && pattern[pos + 1] is not ('=' or '!'))
                    {
                        // Named capture (?<name>...)
                        var endName = pattern.IndexOf('>', pos + 1);
                        if (endName < 0) return false;
                        pos = endName + 1;
                        if (!ParseGroupBody(pattern, ref pos, cs, splitDots, ref current, ref currentCs, cs, Flush, branchRuns))
                            return false;
                        continue;
                    }
                    // Comments (?#...) ignore backslash escapes and are transparent to following quantifiers: bypass conservatively.
                    if (pattern[pos] == '#') return false;
                    // Anything else (lookarounds, conditionals, etc.): skip conservatively.
                    Flush();
                    if (!SkipToCloseParen(pattern, ref pos)) return false;
                    ConsumeQuantifier(pattern, ref pos);
                    continue;
                }
                // Plain capturing group (...)
                if (!ParseGroupBody(pattern, ref pos, cs, splitDots, ref current, ref currentCs, cs, Flush, branchRuns))
                    return false;
                continue;
            }
            if (ch == '[')
            {
                Flush();
                if (!SkipCharClass(pattern, ref pos)) return false;
                ConsumeQuantifier(pattern, ref pos);
                continue;
            }
            if (ch is '.' or '^' or '$')
            {
                Flush();
                pos++;
                ConsumeQuantifier(pattern, ref pos);
                continue;
            }
            if (ch is '*' or '+' or '?' or '{')
            {
                // Stray quantifier without atom; break conservatively.
                Flush();
                pos++;
                continue;
            }

            char? literal = null;
            if (ch == '\\')
            {
                pos++;
                if (pos >= pattern.Length) return false;
                var esc = pattern[pos++];
                literal = esc switch
                {
                    't' => '\t',
                    'r' => '\r',
                    'n' => '\n',
                    '.' or '*' or '+' or '?' or '(' or ')' or '[' or ']' or '{' or '}' or '\\' or '^' or '$' or '|' or '/' or '-' or '_' or ' ' => esc,
                    _ => null
                };
                if (literal is null)
                {
                    // Octal escapes and numeric backreferences (\0..\7) can consume up to 3 digits: bypass conservatively.
                    if (esc is >= '0' and <= '7') return false;
                    // Skip \p{...}, \P{...}, \uXXXX, \xXX, \cX
                    if (esc is 'p' or 'P' && pos < pattern.Length && pattern[pos] == '{')
                    {
                        var close = pattern.IndexOf('}', pos + 1);
                        if (close >= 0) pos = close + 1;
                    }
                    else if (esc == 'u' && pos + 4 <= pattern.Length) pos += 4;
                    else if (esc == 'x' && pos + 2 <= pattern.Length) pos += 2;
                    else if (esc == 'c' && pos < pattern.Length) pos++;
                }
            }
            else
            {
                literal = ch;
                pos++;
            }

            var quant = ConsumeQuantifier(pattern, ref pos);
            if (literal is null || quant.Min == 0 || literal.Value >= 0x80 || (splitDots && literal.Value == '.'))
            {
                Flush();
                continue;
            }
            // Required ASCII literal character (quant.Min >= 1).
            if (current.Length == 0) currentCs = cs;
            else if (currentCs != cs) currentCs = false; // Conservative: mix becomes case-insensitive.
            current.Append(literal.Value);
            if (quant.Max != 1) Flush();
        }

        if (stopAtCloseParen && !sawCloseParen) return false;
        Flush();
        caseSensitive = cs;
        if (!hasTopLevelAlt) runs.AddRange(branchRuns);
        return true;
    }

    private static bool ParseGroupBody(string pattern, ref int pos, bool groupCs, bool splitDots,
        ref StringBuilder current, ref bool currentCs, bool outerCs, Action flush, List<(string Text, bool CaseSensitive)> branchRuns)
    {
        var innerRuns = new List<(string Text, bool CaseSensitive)>();
        var saved = groupCs;
        if (!ParseSequence(pattern, ref pos, stopAtCloseParen: true, ref saved, splitDots, innerRuns)) return false;
        var quant = ConsumeQuantifier(pattern, ref pos);
        flush();
        if (quant.Min >= 1) branchRuns.AddRange(innerRuns);
        currentCs = outerCs;
        return true;
    }

    private static bool SkipToCloseParen(string pattern, ref int pos)
    {
        var depth = 1;
        while (pos < pattern.Length && depth > 0)
        {
            var c = pattern[pos];
            if (c == '\\')
            {
                if (pos + 1 >= pattern.Length) return false;
                // \cX consumes a third character (e.g. \c\ or \c)); bypass conservatively.
                if (pattern[pos + 1] == 'c') return false;
                pos += 2;
                continue;
            }
            if (c == '[') { if (!SkipCharClass(pattern, ref pos)) return false; continue; }
            if (c == '(')
            {
                // Inline comments (?#...) can contain unescaped parens/brackets; bypass conservatively.
                if (pos + 2 < pattern.Length && pattern[pos + 1] == '?' && pattern[pos + 2] == '#') return false;
                depth++;
            }
            else if (c == ')') depth--;
            pos++;
        }
        return depth == 0;
    }

    private static bool SkipCharClass(string pattern, ref int pos)
    {
        if (pos >= pattern.Length || pattern[pos] != '[') return false;
        pos++;
        if (pos < pattern.Length && pattern[pos] == '^') pos++;
        if (pos < pattern.Length && pattern[pos] == ']') pos++;
        while (pos < pattern.Length)
        {
            var c = pattern[pos++];
            if (c == '\\')
            {
                if (pos >= pattern.Length) return false;
                // \cX control-char escape consumes two chars after backslash (e.g. [\c]] is U+001D followed by closing ']'); bypass conservatively.
                if (pattern[pos] == 'c') return false;
                pos++;
                continue;
            }
            // .NET character class subtraction (e.g. [a-z-[b]]): bypass conservatively rather than misparsing the outer ']'.
            if (c == '-' && pos < pattern.Length && pattern[pos] == '[') return false;
            if (c == ']') return true;
        }
        return false;
    }

    private readonly record struct Quantifier(int Min, int Max);

    private static Quantifier ConsumeQuantifier(string pattern, ref int pos)
    {
        if (pos >= pattern.Length) return new(1, 1);
        var c = pattern[pos];
        Quantifier result;
        if (c == '?') { pos++; result = new(0, 1); }
        else if (c == '*') { pos++; result = new(0, int.MaxValue); }
        else if (c == '+') { pos++; result = new(1, int.MaxValue); }
        else if (c == '{')
        {
            var save = pos;
            pos++;
            var minStart = pos;
            while (pos < pattern.Length && char.IsAsciiDigit(pattern[pos])) pos++;
            if (pos == minStart || pos >= pattern.Length) { pos = save; return new(1, 1); }
            var min = int.TryParse(pattern.AsSpan(minStart, pos - minStart), out var m) ? m : 0;
            var max = min;
            if (pattern[pos] == ',')
            {
                pos++;
                var maxStart = pos;
                while (pos < pattern.Length && char.IsAsciiDigit(pattern[pos])) pos++;
                if (pos == maxStart) max = int.MaxValue;
                else max = int.TryParse(pattern.AsSpan(maxStart, pos - maxStart), out var mx) ? mx : int.MaxValue;
            }
            if (pos >= pattern.Length || pattern[pos] != '}') { pos = save; return new(1, 1); }
            pos++;
            result = new(min, max);
        }
        else return new(1, 1);

        // Optional lazy '?' after quantifier.
        if (pos < pattern.Length && pattern[pos] == '?') pos++;
        return result;
    }
}
