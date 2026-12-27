using System.Text;
using System.Text.Json;

namespace Varia.Proofs.GraphFiles.Tests;

static class ReaderTests
{
    const string Q3 = "\"\"\"";

    /// <summary>What each text means, in the notation of Describe. The texts are our own, written from the KDL 2 text.</summary>
    static readonly (string Text, string Meaning)[] Good =
    [
        ("", ""), ("\n\n  // nothing\n", ""), ("a", "a"), ("a;b\nc", "a;b;c"), ("a 1 b=2 \"c d\"", "a 1 b=2 \"c d\""),
        ("a{b;c}", "a{b;c}"), ("a { b { c; } }\n", "a{b{c}}"), ("a {}", "a{}"), ("\"a b\" #\"c\"#=\"d\"", "a b c=\"d\""),
        ("a b = 1", "a b=1"), ("a b /* x */ = /* y */ 1", "a b=1"), ("a b \\\n = \\ // c\n 1", "a b=1"), ("(t)a (u8)1 b=(\"x y\")2 ( z ) 3", "(t)a (u8)1 b=(x y)2 (z)3"),
        ("a \\\n  1 \\ /* x */ // why\n 2\nb", "a 1 2;b"), ("a \\", "a"),
        ("a /* x /* y */ z */ 1", "a 1"), ("a/**/1", "a 1"), ("/- a 1 { b }\nc", "c"), ("a /-1 /- b=2 3 /-{ x } { y } /-{ z }", "a 3{y}"), ("a 1/-2 3", "a 1 3"), ("a /-\n\n// x\n1 2", "a 2"),
        ("a #true #false #null #inf #-inf #nan", "a #true #false #null #inf #-inf #nan"),
        ("a 0x1F_a 0o17 -0b1_0 1_000.5_0e-1_0 +7 1__", "a 0x1F_a 0o17 -0b1_0 1_000.5_0e-1_0 +7 1__"),
        ("a - + -- .a -.a +b a.b.c a-1 <x> r\u00E9sum\u00E9 \uD83D\uDE00 _1 ,", "a \"-\" \"+\" \"--\" \".a\" \"-.a\" \"+b\" \"a.b.c\" \"a-1\" \"<x>\" \"r\u00E9sum\u00E9\" \"\uD83D\uDE00\" \"_1\" \",\""),
        ("a \"\\n\\r\\t\\\\\\\"\\b\\f\\s\\u{1F600}\\u{41}\"", "a \"\n\r\t\\\"\b\f \uD83D\uDE00A\""), ("a \"x \\   y\" \"x\\\n\n   y\"", "a \"x y\" \"xy\""),
        ("a #\"\\n \"x\" \"#", "a \"\\n \"x\" \""), ("a ##\"x\"#y\"##", "a \"x\"#y\""), ("a \"\" #\"\"# ##\"\"##", "a \"\" \"\" \"\""), ("a #\"\"x\"\"#", "a \"\"x\"\""),
        ($"a {Q3}\n  x\n    y\n\n  z\n  {Q3}", "a \"x\n  y\n\nz\""), ($"a {Q3}\n{Q3}", "a \"\""), ($"a {Q3}\n   {Q3} 1", "a \"\" 1"), ($"a {Q3}\n \n {Q3}", "a \"\""), ($"a {Q3}\n\n\n{Q3}", "a \"\n\""),
        ($"a {Q3}\r\n  x\r\n \t \r\n  y\r  z\n  {Q3}", "a \"x\n\ny\nz\""), ($"a {Q3}\n  x \\\ny\n  z\n  \\   {Q3}", "a \"x y\nz\""), ($"a {Q3}\n  \\sx\\n\"\"y\\{Q3}\n  {Q3}", "a \" x\n\"\"y\"\"\"\""),
        ($"a #{Q3}\n  C:\\new \"{Q3}\n  {Q3}#", "a \"C:\\new \"\"\"\"\""), ($"a {Q3}\n\t \tx\n\t {Q3}", "a \"\tx\""),
        ("a 1\u0085b\u2028c\u2029d\u000Be\u000Cf\rg\r\nh", "a 1;b;c;d;e;f;g;h"), ("a\u00A01\u30002", "a 1 2"), ("a x=1 x=2", "a x=1 x=2"), ("\uFEFFa", "a"), ("/- kdl-version 2\na", "a"),
        ("if #\"facts.Os.Id == \"ubuntu\" && facts.Os.Version >= \"24.04\"\"# id=c8w4r", "if \"facts.Os.Id == \"ubuntu\" && facts.Os.Version >= \"24.04\"\" id=\"c8w4r\"")
    ];

    /// <summary>Broken texts, with the line and the column where a person must look.</summary>
    static readonly (string Text, int Line, int Column)[] Bad =
    [
        ("a {", 1, 3), ("a {\n b {\n }\n", 1, 3), ("a\n}", 2, 1), ("a \"x", 1, 3), ("a \"x\ny\"", 1, 3), ("a #\"x\"", 1, 4), ("a /* x /* y */", 1, 3), ("a \"x\" \"y\"z", 1, 10), ("a\"b\"", 1, 2), ("a 1{} 2", 1, 7),
        ("a {} {}", 1, 6), ("a {}\nb {} c", 2, 6), ("1 2", 1, 1), ("#true", 1, 1), ("a true", 1, 3), ("a null", 1, 3), ("a inf", 1, 3), ("a -inf=1", 1, 3), ("a nan", 1, 3), ("a #yes", 1, 3), ("a ##true", 1, 3),
        ("a 1x", 1, 3), ("a 1.", 1, 3), ("a 1.x", 1, 3), ("a .1", 1, 3), ("a -.1", 1, 3), ("a 0x", 1, 3), ("a 0x_1", 1, 3), ("a 0b2", 1, 3), ("a 1e", 1, 3), ("a 1_.2_.3", 1, 3),
        ("a b=", 1, 5), ("a b=\n1", 1, 5), ("a =1", 1, 3), ("a 1=2", 1, 4), ("a (t)b=1", 1, 7), ("a (t", 1, 3), ("a (t) ", 1, 7), ("a (1)2", 1, 4), ("(t)", 1, 4), ("a [1]", 1, 3), ("a b,c]", 1, 6), ("a ]", 1, 3),
        ("a \\ b", 1, 5), ("a \"\\q\"", 1, 4), ("a \"\\u{D800}\"", 1, 4), ("a \"\\u{110000}\"", 1, 4), ("a \"\\u{}\"", 1, 4), ("a \"\\u{1234567}\"", 1, 4),
        ($"a {Q3}x{Q3}", 1, 6), ($"a {Q3}\n x{Q3}", 2, 3), ($"a {Q3}\n  x\n y\n  {Q3}", 3, 1), ($"a {Q3}\n\tx\n  y\n\t{Q3}", 3, 1), ($"a {Q3}\n  x\\\n  {Q3}", 3, 3), ($"a {Q3}\n  x\n", 1, 3), ($"a {Q3}\n  x\\q\n  {Q3}", 2, 4),
        ($"a {Q3}\n  x\\\n  y\\\\\\n\\q\n  {Q3}", 3, 8), ($"a {Q3}\n  \\\"\n\n  \\\n  \\s \\u{{D800}}\n  {Q3}", 5, 6),
        ("a /-", 1, 3), ("a { /- }", 1, 5), ("a /- /- 1", 1, 3), ("a \u0007", 1, 3), ("a // \u202E", 1, 6), ("a \"\uFEFF\"", 1, 4), ("\uFEFFa }", 1, 3), ("a\r\nb\r\n }", 3, 2), ("a /-{} 1", 1, 8), ("/- kdl-version 1\na", 1, 16), ("a ;;", 1, 4)
    ];

    public static void Run(Cases cases)
    {
        cases.Run("reads everything that KDL 2 has", () =>
        {
            foreach (var (text, meaning) in Good)
            {
                var document = Whole(text);
                Check.That(Describe(document.Nodes) == meaning, $"{JsonSerializer.Serialize(text)} is read as {Describe(document.Nodes)}");
            }
        });
        cases.Run("names the line and column of every mistake", () =>
        {
            foreach (var (text, line, column) in Bad)
            {
                var error = Check.Throws<KdlException>(() => KdlReader.Read(text), JsonSerializer.Serialize(text));
                Check.That((error.Line, error.Column) == (line, column), $"{JsonSerializer.Serialize(text)} should be wrong at line {line}, column {column}. It says: {error.Message}");
            }
        });
        cases.Run("refuses bytes that are not UTF-8, with their place", () =>
        {
            var error = Check.Throws<KdlException>(() => new GraphEditor([.. "\uFEFFgraph g id=g1 {\n  \u00E9 "u8, 0xC3, 0x28, .. "\n}\n"u8]), "The file");
            Check.That((error.Line, error.Column) == (2, 5), error.Message);
        });
        cases.Run("refuses very deep nesting instead of crashing", () =>
        {
            Check.Throws<KdlException>(() => KdlReader.Read(string.Concat(Enumerable.Repeat("a {", 200_000))), "The nesting");
            Check.Throws<KdlException>(() => KdlReader.Read("a " + string.Concat(Enumerable.Repeat("/*", 200_000))), "The comment");
            Whole(string.Concat(Enumerable.Repeat("a {\n", KdlReader.DeepestBlock)) + string.Concat(Enumerable.Repeat("}\n", KdlReader.DeepestBlock)));
        });
        cases.Run("opening and saving changes not one byte", () =>
        {
            var folder = Directory.CreateTempSubdirectory("varia-graph-files-");
            try
            {
                foreach (var name in Sample.All)
                    foreach (var text in new[] { Sample.Read(name), Decorated(Sample.Read(name)) })
                        foreach (var bytes in new[] { text, text.Replace("\n", "\r\n"), "\uFEFF" + text, "\uFEFF" + text.Replace("\n", "\r\n"), text.TrimEnd('\n'), Mixed(text) }.Select(KdlText.Encode))
                        {
                            var path = Path.Combine(folder.FullName, name);
                            File.WriteAllBytes(path, bytes);
                            var stamp = new DateTime(2020, 1, 1, 0, 0, 0, DateTimeKind.Utc);
                            File.SetLastWriteTimeUtc(path, stamp);
                            var editor = GraphEditor.Open(path);
                            Check.Same(bytes, editor.Bytes, name);
                            Check.That(!editor.Save(path) && File.GetLastWriteTimeUtc(path) == stamp, $"{name} was written without a change");
                            // Written after an edit and written again after its undo.
                            var step = editor.Graph.Items.First(item => item.Word == "step").Id!;
                            editor.Rename(step, "renamed");
                            Check.That(editor.Save(path), "The edit was not saved");
                            Check.Same(editor.Bytes, File.ReadAllBytes(path), $"{name}, saved");
                            editor.Undo();
                            Check.That(editor.Save(path), "The undo was not saved");
                            Check.Same(bytes, File.ReadAllBytes(path), $"{name}, saved after undo");
                        }
                Check.That(folder.GetFiles().Length == Sample.All.Length, "A file was left behind");
            }
            finally { folder.Delete(recursive: true); }
        });
        cases.Run("a comment, a blank line and odd spacing around every element", () =>
        {
            foreach (var name in Sample.All)
            {
                var text = Sample.Read(name);
                var odd = Decorated(text);
                KdlDocument before = Whole(text), after = Whole(odd);
                Check.That(Describe(before.Nodes) == Describe(after.Nodes), $"{name} means something else");
                static List<string> Comments(KdlDocument document) => document.Pieces.Where(piece => piece.Kind is KdlPieceKind.LineComment or KdlPieceKind.BlockComment).Select(piece => document.Text[piece.Start..piece.End]).ToList();
                var numbers = Comments(after).Where(comment => comment.Contains('~')).Select(comment => int.Parse(comment.Split('~')[1])).ToList();
                Check.That(numbers.Count > 1500 || name != "nightly-close.graph", $"Only {numbers.Count} comments were put in");
                Check.That(numbers.SequenceEqual(Enumerable.Range(1, numbers.Count)), $"{name}: a comment was lost");
                Check.That(Comments(after).Where(comment => !comment.Contains('~')).SequenceEqual(Comments(before)), $"{name}: a comment of the sample was lost");
            }
        });
        cases.Run("20000 damaged texts are read whole or refused with a place", () =>
        {
            var random = new Random(5);
            string[] bits = ["\"", "#", "{", "}", "\\", "/", "-", "*", "=", "(", ")", ";", "\n", "\r", "\t", " ", "a", "1", "\"\"\"", "/-", "/*", "*/", "//", "\u2028", "\uFEFF", "\uD83D\uDE00", "\u0000"];
            var text = Sample.Read("load-orders.graph");
            int read = 0, refused = 0;
            for (var i = 0; i < 20_000; i++)
            {
                var broken = text;
                for (var n = random.Next(1, 4); n > 0; n--)
                {
                    var at = random.Next(broken.Length);
                    broken = random.Next(3) switch { 0 => broken.Remove(at, Math.Min(random.Next(1, 30), broken.Length - at)), 1 => broken.Insert(at, bits[random.Next(bits.Length)]), _ => broken.Remove(at, 1).Insert(at, bits[random.Next(bits.Length)]) };
                }
                try { Whole(broken); read++; }
                catch (KdlException error)
                {
                    refused++;
                    var lines = 1 + broken.ReplaceLineEndings("\n").Replace('\u000B', '\n').Count(c => c == '\n');
                    Check.That(error.Line >= 1 && error.Line <= lines && error.Column >= 1, $"The place is not in the text: {error.Message}");
                }
            }
            Console.WriteLine($"Damaged texts: {read} could be read, {refused} were refused");
            Check.That(read > 1000 && refused > 1000, "The damage is too small or too large to say anything");
        });
        cases.Run("20000 random values are written so that they are read back the same", () =>
        {
            var random = new Random(7);
            string[] bits = ["\"", "\"\"\"", "#", "\\", "\n", "\n", "\r", "\t", " ", "  ", "a", "b c", "1", "{", "//", "\u2028", "\u0085", "\u000B", "\uFEFF", "\uD83D\uDE00", "\u0000", "\u202E", "\u00A0", "true"];
            const string start = "graph g id=g1 {\n\tstep a id=s1 {\n\t\tquery x\n\t}\n}\n";
            var editor = new GraphEditor(KdlText.Encode(start));
            for (var i = 0; i < 20_000; i++)
            {
                var value = string.Concat(Enumerable.Range(0, random.Next(8)).Select(_ => bits[random.Next(bits.Length)]));
                editor.SetSetting(new GraphAddress("s1", "query"), random.Next(3) switch { 0 => NewValue.Word(value), 1 => NewValue.Code(value), _ => NewValue.Text(value) });
                var entry = editor.Graph.Item("s1").Settings.Single().Entries.Single();
                Check.That(entry.Value.Text == value, $"{JsonSerializer.Serialize(value)} is read back as {JsonSerializer.Serialize(entry.Value.Text)}");
            }
            while (editor.CanUndo) editor.Undo();
            Check.Same(KdlText.Encode(start), editor.Bytes, "after 20000 undos");
        });
    }

    /// <summary>Reads any KDL files, such as the examples of the design or test files from elsewhere. Prints which it refuses.</summary>
    public static int ReadFiles(string[] paths)
    {
        int read = 0, refused = 0;
        foreach (var path in paths)
        {
            try { Whole(KdlText.Decode(File.ReadAllBytes(path))); read++; }
            catch (KdlException error) { refused++; Console.WriteLine($"{Path.GetFileName(path)}: {error.Message}"); }
        }
        Console.WriteLine($"{read} read, {refused} refused");
        return refused == 0 ? 0 : 1;
    }

    /// <summary>Reads a text and checks that the pieces are the whole of it, and that the bytes come back.</summary>
    public static KdlDocument Whole(string text)
    {
        var document = KdlReader.Read(text);
        var at = 0;
        foreach (var piece in document.Pieces)
        {
            Check.That(piece.Start == at && piece.End > at, $"There is a gap at {at}");
            at = piece.End;
        }
        Check.That(at == text.Length, "The end is missing");
        Check.That(KdlText.Decode(KdlText.Encode(text)) == text, "The bytes do not come back");
        return document;
    }

    /// <summary>What a text means, without how it is written.</summary>
    public static string Describe(IEnumerable<KdlNode> nodes) => string.Join(';', nodes.Where(node => !node.Disabled).Select(node =>
    {
        static string Type(string? type) => type == null ? "" : $"({type})";
        static string Value(KdlValue value) => value.Kind == KdlValueKind.Text ? $"\"{value.Text}\"" : value.Text;
        return Type(node.Type) + node.Name + string.Concat(node.Entries.Where(entry => !entry.Disabled).Select(entry => $" {(entry.Key == null ? "" : entry.Key + "=")}{Type(entry.Type)}{Value(entry.Value)}")) + (node.Body == null ? "" : $"{{{Describe(node.Body.Nodes)}}}");
    }));

    /// <summary>The same graph with a numbered comment, a blank line and odd spacing wherever KDL allows them.</summary>
    public static string Decorated(string text)
    {
        var pieces = KdlReader.Read(text).Pieces;
        var odd = new StringBuilder();
        var n = 0;
        for (var i = 0; i < pieces.Count; i++)
        {
            var piece = pieces[i];
            var was = text[piece.Start..piece.End];
            var before = i == 0 ? KdlPieceKind.LineEnd : pieces[i - 1].Kind;
            var next = i + 1 < pieces.Count ? pieces[i + 1].Kind : KdlPieceKind.LineEnd;
            switch (piece.Kind)
            {
                case KdlPieceKind.Space when before == KdlPieceKind.LineEnd:
                    odd.Append(was);
                    // Not in front of a comment, or the sample's own notes would be torn off.
                    if (next is not (KdlPieceKind.LineComment or KdlPieceKind.BlockComment)) odd.Append($"// ~{++n}~ above\n\n \t{was}/* ~{++n}~ in\n front */ ");
                    break;
                case KdlPieceKind.Space: odd.Append($"\t /* ~{++n}~ */  "); break;
                case KdlPieceKind.Equals: odd.Append($" /* ~{++n}~ */=\t"); break;
                case KdlPieceKind.LineEnd when before is not (KdlPieceKind.LineEnd or KdlPieceKind.LineComment or KdlPieceKind.BlockComment): odd.Append($"\t// ~{++n}~ behind\n\n"); break;
                default: odd.Append(was); break;
            }
        }
        return odd.ToString();
    }

    /// <summary>Every kind of line end that KDL knows, one after the other.</summary>
    static string Mixed(string text)
    {
        string[] ends = ["\n", "\r\n", "\r", "\u0085", "\u000B", "\u000C", "\u2028", "\u2029"];
        var i = 0;
        return string.Concat(text.Split('\n').SelectMany(line => new[] { line, ends[i++ % ends.Length] }).SkipLast(1));
    }
}
