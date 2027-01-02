using System.Text;

namespace Varia.Backend.Results;

internal static partial class ViewSorter
{
    // SQL_Latin1_General_CP1_CI_AS on non-Unicode text uses SQL sort order 52.
    // Index the weights by source byte: Š and š, for example, have distinct weights.
    private static class LatinSql
    {
        public const byte End = 33;
        public static readonly Encoding CodePage = CodePagesEncodingProvider.Instance.GetEncoding(1252)!;
        public static readonly string Characters = CodePage.GetString(Enumerable.Range(0, 256).Select(i => (byte)i).ToArray());
        public static readonly (byte Prefix, byte Primary, byte Accent)[] Weights = BuildWeights();

        private static (byte, byte, byte)[] BuildWeights()
        {
            var weights = new (byte Prefix, byte Primary, byte Accent)[256];
            for (byte i = 0; i < 32; i++) weights[i].Primary = i;
            // Reserve End and the two neighboring weights for space padding.
            byte next = End + 2;
            for (var c = '!'; c <= '~'; c++)
                if (!char.IsAsciiLetterOrDigit(c)) weights[c].Primary = next++;
            for (var i = 127; i <= 191; i++) weights[i].Primary = next++;
            weights['×'].Primary = next++;
            weights['÷'].Primary = next++;
            for (var c = '0'; c <= '9'; c++) weights[c].Primary = next++;
            foreach (var family in new[]
            {
                "AÀÁÂÃÄÅ", "B", "CÇ", "D", "EÈÉÊË", "F", "G", "H", "IÌÍÎÏ", "J", "K", "L", "M", "NÑ",
                "OÒÓÔÕÖØ", "P", "Q", "R", "S", "T", "UÙÚÛÜ", "V", "W", "X", "YÝÿ", "Z", "Ð", "Þ"
            })
            {
                for (byte accent = 0; accent < family.Length; accent++)
                {
                    var c = family[accent];
                    weights[c] = weights[char.ToLowerInvariant(c)] = (0, next, accent);
                }
                next++;
            }
            // Æ sorts after AË but before ÀE. The extra weight belongs to the second letter.
            weights['Æ'] = weights['æ'] = (weights['A'].Primary, weights['E'].Primary, 5);
            weights['ß'] = (weights['S'].Primary, weights['S'].Primary, 1);
            return weights;
        }
    }

    /// <summary>Compare the full primary sequence before any accents. The caller trims trailing
    /// spaces. An internal run of spaces compares below the end marker if followed by a control
    /// and above it otherwise, so a padded prefix can never compare against the accent bytes.</summary>
    internal static int WriteLatinSqlKey(ReadOnlySpan<char> text, ref byte[] key, Action<int>? growing = null)
    {
        if (key.Length <= text.Length) GrowKey(ref key, text.Length + 1, growing);
        var bytes = LatinSql.CodePage.GetBytes(text, key);
        var weights = LatinSql.Weights;
        int length = 0, accents = 0;
        for (var i = 0; i < text.Length; i++)
        {
            // Compare may apply the left varchar column's collation to a Unicode value on the right.
            // Keep unrepresentable text apart from both '?' and any best-fit substitution.
            if (bytes != text.Length || text[i] != LatinSql.Characters[key[i]])
            {
                var needed = checked(1 + text.Length * 2);
                if (key.Length < needed) GrowKey(ref key, needed, growing);
                key[0] = 255; // Outside the primary weights.
                return 1 + Encoding.BigEndianUnicode.GetBytes(text, key.AsSpan(1));
            }
            var weight = weights[key[i]];
            length += weight.Prefix == 0 ? 1 : 2;
            if (weight.Accent != 0) accents = length;
        }

        // Expand backwards in place. Accents after the last nonzero one are implicit.
        var secondary = length + 1;
        if (key.Length < secondary + accents) GrowKey(ref key, secondary + accents, growing);
        key[length] = LatinSql.End;
        byte space = LatinSql.End;
        for (var i = bytes - 1; i >= 0; i--)
        {
            var value = key[i];
            var (prefix, primary, accent) = weights[value];
            if (value == ' ') primary = space;
            else space = primary < LatinSql.End ? (byte)(LatinSql.End - 1) : (byte)(LatinSql.End + 1);
            key[--length] = primary;
            if (length < accents) key[secondary + length] = accent;
            if (prefix == 0) continue;
            key[--length] = prefix;
            if (length < accents) key[secondary + length] = 0;
        }
        return secondary + accents;
    }
}
