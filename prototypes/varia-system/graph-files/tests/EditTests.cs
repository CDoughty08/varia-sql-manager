namespace Varia.Proofs.GraphFiles.Tests;

/// <summary>One case for each edit: the lines that may change are written down first, then all bytes are compared.</summary>
static class EditTests
{
    static readonly string Night = Sample.Read("nightly-close.graph");

    static readonly (string Name, Func<string, string> Make)[] Formats =
    [
        ("LF", text => text), ("CRLF", text => text.Replace("\n", "\r\n")), ("LF and a byte order mark", text => "\uFEFF" + text), ("CRLF and a byte order mark", text => "\uFEFF" + text.Replace("\n", "\r\n"))
    ];

    static Func<string> Ids() { var n = 0; return () => $"new{++n}"; }

    static void Edit(Cases cases, string name, Action<LinePlan> plan, Action<GraphEditor> edit, Action<GraphEditor>? after = null) => cases.Run(name, () =>
    {
        foreach (var (format, make) in Formats)
        {
            var lines = new LinePlan(Night);
            plan(lines);
            byte[] before = KdlText.Encode(make(Night)), expected = KdlText.Encode(make(lines.Result()));
            Check.That(!before.AsSpan().SequenceEqual(expected), "The plan changes nothing");

            var editor = new GraphEditor(before, Ids());
            var ids = editor.Graph.Items.ToDictionary(item => item.Id!, item => editor.NoteOf(item.Node));
            edit(editor);
            Check.Same(expected, editor.Bytes, format);
            // Whoever is still there is the same step, with the same note.
            if (after == null) foreach (var item in editor.Graph.Items) if (ids.TryGetValue(item.Id!, out var note)) Check.That(editor.NoteOf(item.Node) == note, $"The note of {item.Id} changed");
            after?.Invoke(editor);
            var steps = 0;
            while (editor.CanUndo) { editor.Undo(); steps++; }
            Check.Same(before, editor.Bytes, $"{format}, after undo");
            for (; steps > 0; steps--) editor.Redo();
            Check.Same(expected, editor.Bytes, $"{format}, after redo");
        }
    });

    static GraphAddress A(string id, string word, string? name = null) => new(id, word, name);
    static NewItem Sequence(string name) => new("sequence", name, [], []);

    public static void Run(Cases cases)
    {
        cases.Run("the sample has 60 steps, nested containers and no problem", () =>
        {
            var graph = new GraphEditor(KdlText.Encode(Night)).Graph;
            Check.That(graph.Items.Count(item => item.Word is "step" or "stage") == 60, $"{graph.Items.Count(item => item.Word is "step" or "stage")} steps");
            Check.That(graph.Problems.Count == 0, string.Join("; ", graph.Problems.Select(problem => problem.Text)));
        });

        Settings(cases);
        AddAndDelete(cases);
        Names(cases);
        Wires(cases);
        Moves(cases);
        Copies(cases);
        Notes(cases);
        Refusals(cases);
        Oddities(cases);
    }

    static void Settings(Cases cases)
    {
        Edit(cases, "change a setting", p => p.Change(p.In("step write-stock", "mode"), "append", "replace"), e => e.SetSetting(A("s3b7f", "mode"), NewValue.Word("replace")));
        Edit(cases, "change a setting that has a comment behind it", p => p.Change(p.At("connection warehouse-host //"), "warehouse-host ", "db-host "), e => e.SetSetting(A("sf6d2", "connection"), NewValue.Word("db-host")));
        Edit(cases, "change a setting from fixed to a variable", p => p.Change(p.At("time-limit \"20m\""), "\"20m\"", "from=region"), e => e.SetSetting(A("q6t9s", "time-limit"), NewValue.From("region")));
        Edit(cases, "change a setting from a variable to C#", p => p.Change(p.In("step load tool", "batch-size"), "from=batchSize", "value=#\"region == \"NO\" ? 50 : 5\"#"), e => e.SetSetting(A("sm51d", "batch-size"), NewValue.Code("region == \"NO\" ? 50 : 5")));
        Edit(cases, "change a named setting", p => p.Change(p.At("bind message"), "error.Message", "error.Number"), e => e.SetSetting(A("sn5g8", "bind", "message"), NewValue.Code("error.Number")));
        Edit(cases, "change one line of a text over several lines", p => p.Change(p.At("JOIN dbo.Tills"), "JOIN", "LEFT JOIN"), e =>
            e.SetSetting(A("sh4p1", "query"), NewValue.Text(Value(e, "sh4p1", "query").Replace("JOIN", "LEFT JOIN"))));
        Edit(cases, "add a line to a raw text over several lines", p => p.Add(p.At("DELETE FROM stg.Stock"), "          DELETE FROM stg.\"Odd\\Names\";"), e =>
            e.SetSetting(A("se3m5", "query"), NewValue.Text(Value(e, "se3m5", "query") + "\n  DELETE FROM stg.\"Odd\\Names\";")));
        Edit(cases, "change a text to one over several lines", p => p.Change(p.At("query \"EXEC etl.CloseTills\""), "\"EXEC etl.CloseTills\"", "\"\"\"").Add(p.At("query \"EXEC etl.CloseTills\""), "            EXEC etl.CloseTills;", "", "            SELECT 1;", "            \"\"\""), e =>
            e.SetSetting(A("sy9e3", "query"), NewValue.Text("EXEC etl.CloseTills;\n\nSELECT 1;")));
        Edit(cases, "add a setting", p => p.Add(p.In("step load tool", "batch-size"), "      time-limit \"2h\""), e => e.SetSetting(A("sm51d", "time-limit"), NewValue.Text("2h")));
        Edit(cases, "add a setting to a container", p => p.Add(p.In("sequence reports", "keep-going"), "    time-limit \"2h\""), e => e.SetSetting(A("q3h7s", "time-limit"), NewValue.Text("2h")));
        Edit(cases, "remove a setting with its note", p => p.Remove(p.At("// Two sales with one"), p.At("unique SaleNumber")), e => e.SetSetting(A("sk6h1", "unique"), null));
        Edit(cases, "change, add and remove a property", p => p.Change(p.At("fresh ModifiedAt"), "\"6h\"", "\"8h\"").Change(p.At("fresh ModifiedAt"), " on-fail=warn", "").Change(p.At("for-each shop"), " id=", " name=shop id="), e =>
        {
            e.SetProperty(A("s7c3m", "fresh"), "within", NewValue.Text("8h"));
            e.SetProperty(A("s7c3m", "fresh"), "on-fail", null);
            e.SetProperty(new GraphAddress("l7r3x"), "name", NewValue.Word("shop"));
        });
        Edit(cases, "change a parameter", p => p.Change(p.At("parameter batchSize"), "5000", "8000"), e => e.SetProperty(A("g4n8c2vb", "parameter", "batchSize"), "default", NewValue.Number("8000")));
        Edit(cases, "change a variable", p => p.Change(p.At("var written"), "type=int value=0", "type=bigint value=\"batchSize * 2\""), e =>
        {
            e.SetProperty(A("g4n8c2vb", "var", "written"), "type", NewValue.Word("bigint"));
            e.SetProperty(A("g4n8c2vb", "var", "written"), "value", NewValue.Text("batchSize * 2"));
        });
    }

    static void InCode(GraphEditResult result, string expected)
    {
        var found = string.Join(", ", result.InCode.Select(place => place.What));
        Check.That(found == expected, "In C#: " + found);
    }

    static string Value(GraphEditor editor, string id, string word) => editor.Graph.Item(id).Settings.Single(node => node.Name == word).Arguments.First().Value.Text;

    static void AddAndDelete(Cases cases)
    {
        Edit(cases, "add a step behind another one", p => p.Add(p.Block("step mark-started").Last, "    step tell tool=mail.send id=new1 {", "      connection mail", "      subject \"Started\"", "    }"), e =>
            e.Add(new GraphSpot("q1p7r", Behind: "sm8k4"), new NewItem("step", "tell", [("tool", NewValue.Word("mail.send"))], [new("connection", null, NewValue.Word("mail")), new("subject", null, NewValue.Text("Started"))])));
        Edit(cases, "add a step as the first and one as the last", p => p.Add(p.At("time-limit \"20m\""), "      step begin tool=sql.run id=new1").Add(p.Block("step compare-tills").Last, "      step end tool=sql.run id=new2"), e =>
        {
            e.Add(new GraphSpot("q6t9s", First: true), new NewItem("step", "begin", [("tool", NewValue.Word("sql.run"))], []));
            // The last one still comes before the finally lane.
            e.Add(new GraphSpot("q6t9s"), new NewItem("step", "end", [("tool", NewValue.Word("sql.run"))], []));
        });
        Edit(cases, "add a container with a step in it", p => p.Add(p.Block("step free-space").Last, "  sequence extra id=new1 {", "    step inner tool=sql.run id=new2 {", "      connection sales", "    }", "  } // extra"), e =>
        {
            var box = e.Add(new GraphSpot("g4n8c2vb", Behind: "sf6d2"), Sequence("extra")).NewId!;
            var step = e.Add(new GraphSpot(box), new NewItem("step", "inner", [("tool", NewValue.Word("sql.run"))], [])).NewId!;
            e.SetSetting(A(step, "connection"), NewValue.Word("sales"));
        });
        Edit(cases, "add a step to a lane", p => p.Add(p.Block("step close-tills").Last, "        step tell tool=mail.send id=new1"), e =>
            e.Add(new GraphSpot("q6t9s", "finally"), new NewItem("step", "tell", [("tool", NewValue.Word("mail.send"))], [])));
        // One wire in and one out become one. The note of the step goes too.
        Edit(cases, "delete a step between two others", p => p.Remove(p.Block("step mark-started"), above: 1).Change(p.At("after mark-started on"), "mark-started", "empty-staging"), e => e.Delete("sm8k4"));
        Edit(cases, "delete a row step between two others", p => p.Remove(p.Block("step add-shop")).Change(p.At("in rows from=add-shop.rows"), "add-shop", "read-stock"), e => e.Delete("sa7d4"));
        Edit(cases, "delete a step with several wires", p => p.Remove(p.Block("step build-sheet")).Remove(p.In("step send-sheet", "after build-sheet")).Remove(p.In("step upload-sheet", "after build-sheet")), e => e.Delete("s7h3x"));
        Edit(cases, "delete a step whose result others use", p => p.Remove(p.Block("step last")).Remove(p.At("// Not before the version"), p.At("after last on=success")), e =>
        {
            var result = e.Delete("s2w5n");
            Check.That(result.Broken is [{ Text: "last.Version" }], "The value that lost its step is not in the result");
            InCode(result, "path of odd, path of rejects, subject of send-sheet");
        }, _ => { });
        Edit(cases, "delete a container", p => p.Remove(p.Block("sequence prepare"), above: 1).Remove(p.At("after prepare on=success")), e => e.Delete("q1p7r"));
        // Order wires and row wires are counted apart: the loop still waits for what came before the Data Flow.
        Edit(cases, "delete a Data Flow whose Stage is read elsewhere", p => p.Remove(p.Block("dataflow extract")).Change(p.At("after extract on=success"), "extract", "prepare").Remove(p.At("in rows from=extract.keep")), e => e.Delete("d3f7a"));
    }

    static void Names(Cases cases)
    {
        Edit(cases, "rename a step", p => p.Change(p.At("step last tool"), "last", "previous").Change(p.At("after last on"), "last", "previous").Change(p.At("bind low from"), "last", "previous"), e =>
        {
            // C# is not changed. The result lists every place where a person or the compiler must look.
            InCode(e.Rename("s2w5n", "previous"), "path of odd, path of rejects, subject of send-sheet");
        });
        // The step that is switched off with /- is a comment for KDL, so its wire stays as it is.
        Edit(cases, "rename a step that others and a switched-off step name", p => p.Change(p.At("step old-files"), "old-files", "aged").Change(p.In("step count-files", "after"), "old-files", "aged").Change(p.In("step remove-old", "after"), "old-files", "aged").Change(p.At("files from=old-files"), "old-files", "aged"), e => e.Rename("s5o1e", "aged"));
        Edit(cases, "rename a step that a lane and a setting name", p => p.Change(p.At("step mark-ended"), "mark-ended", "ended").Change(p.At("after mark-ended"), "mark-ended", "ended").Change(p.At("restart-if-changed"), "mark-ended", "ended"), e => e.Rename("s1u7k", "ended"));
        Edit(cases, "rename a step that another one undoes", p => p.Change(p.At("step lock-stock"), "lock-stock", "hold-stock").Change(p.At("after lock-stock"), "lock-stock", "hold-stock").Change(p.At("undoes lock-stock"), "lock-stock", "hold-stock"), e => e.Rename("sl3k9", "hold-stock"));
        Edit(cases, "rename a stage that is read from another Data Flow", p => p.Change(p.At("stage keep"), "keep", "real-sales").Change(p.At("in rows from=extract.keep"), "keep", "real-sales"), e => e.Rename("s1k8d", "real-sales"));
        Edit(cases, "rename a container", p => p.Change(p.At("dataflow extract"), "extract", "collect").Change(p.At("} // extract"), "extract", "collect").Change(p.At("after extract"), "extract", "collect").Change(p.At("in rows from=extract.keep"), "extract", "collect"), e => e.Rename("d3f7a", "collect"));
        Edit(cases, "rename a container with a text over several lines", p => p.Change(p.At("sequence prepare"), "prepare", "get-ready").Change(p.At("} // prepare"), "prepare", "get-ready").Change(p.At("after prepare"), "prepare", "get-ready"), e =>
        {
            var before = Value(e, "se3m5", "query");
            e.Rename("q1p7r", "get-ready");
            Check.That(Value(e, "se3m5", "query") == before, "The text has another value");
        });
        Edit(cases, "rename the item of a loop", p =>
        {
            p.Change(p.At("for-each shop"), "each shop", "each store").Change(p.At("} // shop"), "shop", "store").Change(p.At("after shop"), "shop", "store");
            foreach (var step in new[] { "step ping", "step lock-stock", "step read-stock", "step free-stock" }) p.Change(p.In(step, "connection from=shop"), "shop", "store");
        }, e => InCode(e.Rename("l7r3x", "store"), "for-each of store, if of if, column of add-shop, for-each of till, path of read-till, bind of note-shop"));
        Edit(cases, "rename a parameter", p => p.Change(p.At("parameter batchSize"), "batchSize", "batch-rows").Change(p.In("step write-stock", "batch-size"), "batchSize", "batch-rows").Change(p.In("step load tool", "batch-size"), "batchSize", "batch-rows"), e => e.RenameDeclaration(A("g4n8c2vb", "parameter", "batchSize"), "batch-rows"));
        Edit(cases, "rename a variable", p => p.Change(p.At("var shops"), "shops", "open-shops").Change(p.At("into shops"), "shops", "open-shops"), e =>
            Check.That(e.RenameDeclaration(A("g4n8c2vb", "var", "shops"), "open-shops").InCode is [{ Text: "shops" }], "The loop over it is not listed"));
    }

    static void Wires(Cases cases)
    {
        Edit(cases, "connect two steps", p => p.Add(p.In("step save", "after checks"), "      after swap-stock on=success"), e => e.Connect("s1a6v", "s9r4c"));
        Edit(cases, "connect a step without a wire so far", p => p.Add(p.At("step weekly-sales"), "      after daily-sales on=failure"), e => e.Connect("s5f1t", "s6g2u", "failure"));
        Edit(cases, "connect a container that has a title", p => p.Add(p.At("title \"Which shops?\""), "    after free-space on=success").Remove(p.At("// Not before"), p.At("after last on")), e =>
        {
            e.Disconnect("s2w5n", "sh4p1");
            e.Connect("sf6d2", "sh4p1");
        });
        Edit(cases, "disconnect two steps", p => p.Remove(p.At("after daily-sales")), e => e.Disconnect("s5f1t", "s7h3x"));
        Edit(cases, "disconnect a wire with a note", p => p.Remove(p.At("// Either way"), p.In("step notify", "after reports")), e => e.Disconnect("q3h7s", "s6t4y"));
        Edit(cases, "disconnect and connect rows", p => p.Change(p.At("in rows from=split-size.normal"), "normal", "large").Change(p.In("step load-large", "in rows"), "split-size.large", "extract.keep"), e =>
        {
            e.Disconnect("sx3u7", "sm51d");
            e.ConnectRows("sx3u7", "large", "sm51d");
            e.Disconnect("sx3u7", "sg7i2");
            e.ConnectRows("s1k8d", null, "sg7i2");
        });
    }

    static void Moves(Cases cases)
    {
        // Its own wire now begins at the container that it left, and nothing inside waited for it.
        Edit(cases, "move a step out of a container", p =>
        {
            var (first, last) = p.Block("step count-old");
            p.Change(p.At("after mark-started on"), "mark-started", "prepare").Move(first, last, p.At("} // prepare"), -2);
        }, e => e.Move("sc9v3", new GraphSpot("g4n8c2vb", Behind: "q1p7r")));
        Edit(cases, "move a step into a container", p =>
        {
            // The container waited for this step. A wire from inside to its own container is no wire.
            var (first, last) = p.Block("step free-space");
            p.Remove(p.At("after free-space")).Move(first, last, p.Block("step count-old").Last, 2);
        }, e => e.Move("sf6d2", new GraphSpot("q1p7r")));
        Edit(cases, "move a step with a note and wires into a container", p =>
        {
            var note = p.At("// Finance starts");
            var (_, last) = p.Block("step notify");
            // It waited for reports. Its other two wires come from outside, so they now lead to the container.
            p.Remove(p.At("// Either way"), p.In("step notify", "after reports")).Remove(p.At("after remove-old")).Remove(p.At("after update-stats"))
                .Add(p.In("sequence reports", "after publish"), "    after remove-old on=success", "    after update-stats on=success")
                .Move(note, last, p.Block("step upload-sheet").Last, 2).Remove(p.In("step old-files", "after reports"));
        }, e =>
        {
            // Old files waits for reports and would close a circle.
            e.Disconnect("q3h7s", "s5o1e");
            e.Move("s6t4y", new GraphSpot("q3h7s"));
        });
        Edit(cases, "move a container with a text over several lines out", p =>
        {
            var (first, last) = p.Block("for-each till");
            p.Move(first, last, p.Block("if \"shop.HasStock").Last, -2).Remove(p.At("after till on")).Add(p.In("sequence tills", "after ping"), "      after till on=success");
        }, e =>
        {
            var before = Value(e, "sz8q5", "query");
            e.Move("l2c8y", new GraphSpot("l7r3x", Behind: "c8w4r"));
            Check.That(Value(e, "sz8q5", "query") == before, "The text has another value");
        });
        Edit(cases, "move a Data Flow whose Stage is read elsewhere", p =>
        {
            var (first, last) = p.Block("dataflow extract");
            p.Remove(p.At("after prepare on")).Change(p.At("after extract"), "extract", "prepare").Change(p.At("in rows from=extract.keep"), "extract.", "prepare.extract.").Move(first, last, p.Block("step count-old").Last, 2);
        }, e => e.Move("d3f7a", new GraphSpot("q1p7r")));
        Edit(cases, "move a step beside another one in the same container", p => { var (first, last) = p.Block("step weekly-sales"); p.Move(first, last, p.In("sequence reports", "keep-going"), 0); }, e => e.Move("s6g2u", new GraphSpot("q3h7s", First: true)));

        Edit(cases, "wrap two steps", p =>
        {
            int first = p.At("step rebuild-index"), last = p.Block("step update-stats").Last;
            p.Remove(p.In("step rebuild-index", "after history")).Shift(first, last, 2)
                .Add(first - 1, "  sequence care id=new1 {", "    after history on=success").Add(last, "  } // care").Change(p.At("after update-stats"), "update-stats", "care");
        }, e => e.Wrap(["s8r4h", "s9s5i"], Sequence("care")));
        Edit(cases, "wrap a step whose result others use", p =>
        {
            var (first, last) = p.Block("step last");
            p.Shift(first, last, 2).Add(first - 1, "  sequence versions id=new1 {").Add(last, "  } // versions").Change(p.At("after last on"), "last", "versions").Change(p.At("bind low"), "last.", "versions.last.");
        }, e => InCode(e.Wrap(["s2w5n"], Sequence("versions")), "path of odd, path of rejects, subject of send-sheet"));
        Edit(cases, "wrap steps that do not stand together", p =>
        {
            var (first, last) = p.Block("step old-files");
            var (second, end) = p.Block("step remove-old");
            p.Remove(p.In("step old-files", "after reports")).Shift(first, last, 2).Add(first - 1, "  sequence tidy id=new1 {", "    title \"Tidy up\"", "    after reports on=success");
            p.Move(second, end, last, 2).Add(last, "  } // tidy").Change(p.In("step count-files", "after old-files"), "old-files", "tidy").Change(p.At("after remove-old"), "remove-old", "tidy");
        }, e => e.Wrap(["s6p2f", "s5o1e"], new NewItem("sequence", "tidy", [], [new("title", null, NewValue.Text("Tidy up"))])));
        Edit(cases, "wrap a container with a text over several lines", p =>
        {
            var (first, last) = p.Block("sequence prepare");
            p.Remove(p.At("after list-shops")).Remove(p.At("after free-space")).Shift(first - 1, last, 2)
                .Add(first - 2, "  sequence start id=new1 {", "    after list-shops on=success", "    after free-space on=success").Add(last, "  } // start").Change(p.At("after prepare on"), "prepare", "start");
        }, e =>
        {
            var before = Value(e, "se3m5", "query");
            e.Wrap(["q1p7r"], Sequence("start"));
            Check.That(Value(e, "se3m5", "query") == before, "The text has another value");
        });
        Edit(cases, "wrap a step with a text over several lines in an if", p =>
        {
            var (first, last) = p.Block("step send-sheet");
            p.Remove(p.In("step send-sheet", "after build-sheet")).Shift(first, last, 2).Add(first - 1, "    if \"region != null\" id=new1 {", "      after build-sheet on=success").Add(last, "    } // if");
        }, e =>
        {
            var before = Value(e, "s8i4y", "body");
            e.Wrap(["s8i4y"], new NewItem("if", null, [("", NewValue.Text("region != null"))], []));
            Check.That(Value(e, "s8i4y", "body") == before, "The text has another value");
        });

        Edit(cases, "unwrap a container with a text over several lines", p =>
        {
            var (first, last) = p.Block("sequence prepare");
            p.Remove(first - 1, p.In("sequence prepare", "one-transaction")).Remove(last).Shift(p.At("step empty-staging"), last - 1, -2)
                .Add(p.At("step empty-staging"), "    after list-shops on=success", "    after free-space on=success").Change(p.At("after prepare on"), "prepare", "count-old");
        }, e =>
        {
            var before = Value(e, "se3m5", "query");
            e.Unwrap("q1p7r");
            Check.That(Value(e, "se3m5", "query") == before, "The text has another value");
        });
        Edit(cases, "unwrap a container where two begin and one ends", p =>
        {
            var (first, last) = p.Block("sequence checks");
            p.Remove(first, first + 1).Remove(last).Shift(first + 2, last - 1, -2).Add(p.At("step sales-ok"), "      after close-day on=success").Add(p.At("step stock-ok"), "      after close-day on=success").Change(p.At("after checks"), "checks", "both-ok");
        }, e => e.Unwrap("q5v2e"));
        Edit(cases, "unwrap a container where three end", p =>
        {
            var (first, last) = p.Block("sequence reports");
            p.Remove(first, first + 2).Remove(last).Shift(first + 3, last - 1, -2).Add(p.At("step daily-sales"), "    after publish on=success").Add(p.At("step weekly-sales"), "    after publish on=success");
            p.Change(p.In("step old-files", "after reports"), "reports", "send-sheet").Add(p.In("step old-files", "after reports"), "    after upload-sheet on=success");
            p.Change(p.In("step notify", "after reports"), "reports", "send-sheet").Add(p.At("after update-stats"), "    after upload-sheet on=any");
        }, e => e.Unwrap("q3h7s"));
        Edit(cases, "unwrap a container with a finally lane", p =>
        {
            var (first, last) = p.Block("sequence tills");
            var lane = p.Block("step close-tills");
            p.Remove(first, first + 2).Remove(lane.First - 1, last).Shift(first + 3, lane.First - 2, -2).Add(p.At("for-each till"), "      after ping on=success");
        }, e => e.Unwrap("q6t9s"));
    }

    static void Copies(Cases cases)
    {
        Edit(cases, "copy a step with its note and paste it beside", p =>
        {
            var (first, last) = p.Block("step load tool");
            var copy = p.Copy(first - 2, last).Where(line => !line.Contains("in rows")).Select(line => line.Replace("step load ", "step load2 ").Replace("sm51d", "new1")).ToArray();
            p.Add(last, copy);
        }, e => e.Paste(new GraphSpot("d8m2e", Behind: "sm51d"), e.Copy(["sm51d"])));
        Edit(cases, "copy a container with a text over several lines and paste it deeper", p =>
        {
            var (first, last) = p.Block("sequence prepare");
            string[] names = ["prepare", "empty-staging", "mark-started", "count-old"], ids = ["q1p7r", "se3m5", "sm8k4", "sc9v3"], now = ["prepare2", "empty-staging-2", "mark-started-2", "count-old-2"];
            var copy = p.Copy(first - 1, last, 2).Where(line => !line.Contains("after list-shops") && !line.Contains("after free-space")).ToArray();
            for (var i = 0; i < 4; i++) copy = copy.Select(line => line.Replace(ids[i], $"new{i + 1}").Replace($"step {names[i]} ", $"step {now[i]} ").Replace($"sequence {names[i]} ", $"sequence {now[i]} ").Replace($"after {names[i]} ", $"after {now[i]} ").Replace($"}} // {names[i]}", $"}} // {now[i]}")).ToArray();
            p.Add(p.Block("step upload-sheet").Last, copy);
        }, e =>
        {
            var pasted = e.Paste(new GraphSpot("q3h7s"), e.Copy(["q1p7r"])).NewId!;
            Check.That(Value(e, e.Graph.Item(pasted).Items[0].Id!, "query") == Value(e, "se3m5", "query"), "The text has another value");
        });
        Edit(cases, "cut a step and paste it into a lane", p =>
        {
            var (first, last) = p.Block("step update-stats");
            p.Remove(first, last).Remove(p.At("after update-stats")).Add(p.Block("step mark-ended").Last, p.Copy(first, last, 2).Where(line => !line.Contains("after ")).Select(line => line.Replace("s9s5i", "new1")).ToArray());
        }, e =>
        {
            var copy = e.Copy(["s9s5i"]);
            // The note of the wire to it goes with the wire, and the bridge is not wanted here.
            e.Disconnect("s9s5i", "s6t4y");
            e.Delete("s9s5i");
            e.Paste(new GraphSpot("g4n8c2vb", "finally", "s1u7k"), copy);
        });

        cases.Run("paste into a file with other line ends and tabs", () =>
        {
            const string target = "graph small id=g1 {\r\n\tsequence box id=q1 {\r\n\t\tstep one id=s1\r\n\t} // box\r\n}\r\n";
            var from = new GraphEditor(KdlText.Encode(Night));
            var into = new GraphEditor(KdlText.Encode(target), Ids());
            var result = into.Paste(new GraphSpot("q1"), from.Copy(["se3m5"]));
            Check.That(Value(into, result.NewId!, "query") == Value(from, "se3m5", "query"), "The text has another value");
            Check.That(!into.Text.Replace("\r\n", "").Contains('\n'), "A line has another line end");
            Check.That(into.Text.Contains("\t\tstep empty-staging tool=sql.run id=new1 {\r\n"), into.Text);
            into.Undo();
            Check.Same(KdlText.Encode(target), into.Bytes, "after undo");
        });
    }

    static void Notes(Cases cases)
    {
        Edit(cases, "add a note to a step", p => p.Add(p.At("step now") - 1, "  // The newest version that is safe to read.", "  //", "  // Ask Kari."), e => e.SetNote(new GraphAddress("s5j9p"), "The newest version that is safe to read.\n\nAsk Kari."), _ => { });
        Edit(cases, "change one line of a note", p => p.Change(p.At("// Above 10000 the night"), "fills", "fills up"), e => e.SetNote(new GraphAddress("sm51d"), "TODO: ask finance before raising the batch size.\nAbove 10000 the night load fills up the log."), _ => { });
        Edit(cases, "remove a note", p => p.Remove(p.At("// Prices come")), e => e.SetNote(new GraphAddress("d8m2e"), null), _ => { });
        Edit(cases, "change the note of the graph", p => p.Change(p.At("// Runs every night"), "02:00", "03:00"), e => e.SetNote(new GraphAddress("g4n8c2vb"), e.NoteOf(e.Graph.Root.Node)!.Replace("02:00", "03:00")), _ => { });
        Edit(cases, "remove the note of the graph and give it another", p => p.Remove(0, 1).Add(1, "// New."), e => { e.SetNote(new GraphAddress("g4n8c2vb"), ""); e.SetNote(new GraphAddress("g4n8c2vb"), "New."); }, _ => { });
        Edit(cases, "change the notes of a wire, a setting and a parameter", p => p.Change(p.At("// Only lines"), "Only lines", "Lines").Change(p.At("// Two sales"), "March", "May").Add(p.At("parameter batchSize"), "  // NO or SE."), e =>
        {
            e.SetNote(A("s3v7r", "in", "rows"), "Lines that passed the address check.");
            e.SetNote(A("sk6h1", "unique"), "Two sales with one number were a real fault in May.");
            e.SetNote(A("g4n8c2vb", "parameter", "region"), "NO or SE.");
        });
        Edit(cases, "a comment that is no note stays when a note is added", p => p.Add(p.At("the shop system can use"), "    // Slow."), e => e.SetNote(new GraphAddress("s3v7r"), "Slow."), _ => { });
    }

    static void Refusals(Cases cases)
    {
        void Refused(string name, Action<GraphEditor> edit, string says) => cases.Run($"refuse {name}", () =>
        {
            var editor = new GraphEditor(KdlText.Encode(Night));
            var message = Check.Throws<GraphEditException>(() => edit(editor), name).Message;
            Check.That(message.Contains(says), $"It says: {message}");
            // Some prepare the graph with an edit of their own.
            while (editor.CanUndo) editor.Undo();
            Check.Same(KdlText.Encode(Night), editor.Bytes, "after the refused edit");
        });

        Refused("a name that is taken", e => e.Rename("s2w5n", "now"), "there twice");
        Refused("a name that hides an outer one", e => e.Rename("se3m5", "extract"), "hides");
        Refused("a name that is not plain", e => e.Rename("s2w5n", "a.b"), "cannot be a name");
        Refused("a wire that makes a circle", e => e.Connect("sc9v3", "se3m5"), "circle");
        Refused("a wire between steps that are not neighbours", e => e.Connect("se3m5", "s5j9p"), "neighbours");
        Refused("a wrap that makes a circle", e => e.Wrap(["se3m5", "sc9v3"], Sequence("both")), "circle");
        Refused("an if around a step that others wait for", e => e.Wrap(["q1p7r"], new NewItem("if", null, [("", NewValue.Text("a"))], [])), "no name to wait for");
        Refused("an if around a Data Flow whose Stage is read", e => { e.Disconnect("d3f7a", "l7r3x"); e.Wrap(["d3f7a"], new NewItem("if", null, [("", NewValue.Text("a"))], [])); }, "no name from there");
        Refused("a move into a lane with a wire from outside it", e => e.Move("s9s5i", new GraphSpot("g4n8c2vb", "finally")), "a lane");
        Refused("a container in a Data Flow", e => e.Wrap(["s8c2p"], Sequence("both")), "only row steps");
        Refused("the end of a Data Flow around its steps", e => e.Unwrap("d5q9u"), "outside a Data Flow");
        Refused("a move into itself", e => e.Move("q8c3w", new GraphSpot("q5v2e")), "cannot be moved");
        Refused("a wired row step in another Data Flow", e => e.Move("s8c2p", new GraphSpot("d5q9u")), "without a Stage");
        Refused("a row step that others read in another Data Flow", e => { e.Disconnect("s1k6a", "s2l7b"); e.Move("s2l7b", new GraphSpot("d6k2v")); }, "without a Stage");
        Refused("a row step that others read in a lane", e => e.Move("s2l7b", new GraphSpot("g4n8c2vb", "finally")), "no name from there");
        Refused("another id", e => e.SetProperty(new GraphAddress("s2w5n"), "id", NewValue.Word("x")), "never changes");
        Refused("a number that is none", e => e.SetSetting(new GraphAddress("sm51d", "batch-size"), NewValue.Number("12abc")), "cannot be written");
        Refused("a number that would close the step", e => e.SetSetting(new GraphAddress("sm51d", "batch-size"), NewValue.Number("1\n}")), "cannot be written");
        Refused("a character that no file may hold in a note", e => e.SetNote(new GraphAddress("sm51d"), "a\u202Eb"), "would break the file");
        Refused("a step that is not there", e => e.Delete("nope"), "There is no step");
    }

    /// <summary>Files that KDL allows and the designer would not write.</summary>
    static void Oddities(Cases cases)
    {
        void Odd(string name, string before, Action<GraphEditor> edit, string after) => cases.Run(name, () =>
        {
            var editor = new GraphEditor(KdlText.Encode(before), Ids());
            edit(editor);
            Check.Same(KdlText.Encode(after), editor.Bytes, name);
            while (editor.CanUndo) editor.Undo();
            Check.Same(KdlText.Encode(before), editor.Bytes, "after undo");
        });
        const string G = "graph g id=g1 {\n";

        Odd("a step without braces gets them with its first setting", G + "  step a id=s1 // why\n}\n", e => e.SetSetting(A("s1", "to"), NewValue.Text("x")), G + "  step a id=s1 { // why\n    to \"x\"\n  }\n}\n");
        Odd("an empty container gets lines of its own", G + "  sequence a id=q1 {}\n}\n", e => e.Add(new GraphSpot("q1"), new NewItem("step", "b", [], [])), G + "  sequence a id=q1 {\n    step b id=new1\n  } // a\n}\n");
        Odd("a graph without braces and line end gets both", "graph g id=g1", e => e.Add(new GraphSpot("g1"), new NewItem("step", "b", [], [])), "graph g id=g1 {\n  step b id=new1\n}\n");
        Odd("a closing line that says something else stays", G + "  sequence a id=q1 {\n    step b id=s1\n  } // keep me\n}\n", e => e.Rename("q1", "c"), G + "  sequence c id=q1 {\n    step b id=s1\n  } // keep me\n}\n");
        Odd("a closing line without a name gets one", G + "  sequence a id=q1 {\n    step b id=s1\n  }\n}\n", e => e.Rename("q1", "c"), G + "  sequence c id=q1 {\n    step b id=s1\n  } // c\n}\n");
        Odd("names between quotes keep them", G + "  step \"a\" id=s1\n  step b id=s2 {\n    after #\"a\"# on=success\n    bind x from=\"a.Rows\"\n    bind y from=\"\\u{61}.Rows\"\n  }\n}\n", e => e.Rename("s1", "c"), G + "  step \"c\" id=s1\n  step b id=s2 {\n    after #\"c\"# on=success\n    bind x from=\"c.Rows\"\n    bind y from=\"c.Rows\"\n  }\n}\n");
        Odd("containers side by side may use the same name", G + "  sequence x id=q1 {\n    step a id=s1\n    step b id=s2 {\n      after a\n    }\n  } // x\n  sequence y id=q2 {\n    step a id=s3\n    step b id=s4 {\n      after a\n    }\n  } // y\n}\n", e => e.Rename("s1", "c"), G + "  sequence x id=q1 {\n    step c id=s1\n    step b id=s2 {\n      after c\n    }\n  } // x\n  sequence y id=q2 {\n    step a id=s3\n    step b id=s4 {\n      after a\n    }\n  } // y\n}\n");
        Odd("a comment over several lines in front of a step is not cut", G + "  /* one\n     two */ step a id=s1 // three\n  step b id=s2\n}\n", e => e.Delete("s1"), G + "  step b id=s2\n}\n");
        Odd("a statement over several lines moves whole", G + "  step a \\ // why\n    tool=x \\\n    id=s1\n  sequence b id=q1 {\n    step c id=s2\n  } // b\n}\n", e => e.Move("s1", new GraphSpot("q1")), G + "  sequence b id=q1 {\n    step c id=s2\n    step a \\ // why\n      tool=x \\\n      id=s1\n  } // b\n}\n");
        Odd("a text that stands further left than its step does not move", G + "  step a id=s1 {\n    query \"\"\"\n SELECT 1\n   FROM t\n \"\"\"\n  }\n  sequence b id=q1 {\n    step c id=s2\n    step d id=s3 {\n      query \"\"\"\n   SELECT 2\n     FROM u\n   \"\"\"\n    }\n  } // b\n}\n", e => { e.Move("s1", new GraphSpot("q1")); e.Move("s3", new GraphSpot("g1")); },
            G + "  sequence b id=q1 {\n    step c id=s2\n    step a id=s1 {\n      query \"\"\"\n   SELECT 1\n     FROM t\n   \"\"\"\n    }\n  } // b\n  step d id=s3 {\n    query \"\"\"\n   SELECT 2\n     FROM u\n   \"\"\"\n  }\n}\n");
        Odd("a loose comment at the end of a container does not become a note", G + "  sequence a id=q1 {\n    step b id=s1\n    // loose\n  } // a\n  step c id=s2\n}\n", e => { e.Unwrap("q1"); Check.That(e.NoteOf(new GraphAddress("s2")) == null, "It became a note"); }, G + "  step b id=s1\n  // loose\n\n  step c id=s2\n}\n");
        Odd("a value keeps the name that only its own step knows", G + "  step orders id=s1\n  step read id=s2 {\n    format json {\n      rows orders at=x\n      rows lines at=y {\n        parent OrderId from=orders.Id\n      }\n    }\n  }\n}\n", e => e.Rename("s1", "c"), G + "  step c id=s1\n  step read id=s2 {\n    format json {\n      rows orders at=x\n      rows lines at=y {\n        parent OrderId from=orders.Id\n      }\n    }\n  }\n}\n");
        Odd("a name inside a nested setting changes with its step", G + "  step last id=s1\n  step read id=s2 {\n    format json {\n      rows lines at=y {\n        parent OrderId from=last.Id\n      }\n    }\n  }\n}\n", e => e.Rename("s1", "c"), G + "  step c id=s1\n  step read id=s2 {\n    format json {\n      rows lines at=y {\n        parent OrderId from=c.Id\n      }\n    }\n  }\n}\n");
        NoId(cases, G);
        Lanes(cases, G);
        Leftovers(cases, G, Odd);
        Meanings(cases, G, Odd);
        Twins(cases, G, Odd);
        cases.Run("a value that lost its step inside a container is in the result", () =>
        {
            var editor = new GraphEditor(KdlText.Encode(G + "  sequence a id=q1 {\n    step b id=s1\n  } // a\n  step c id=s2 {\n    bind x from=a.b.Rows\n  }\n}\n"));
            Check.That(editor.Delete("s1").Broken is [{ Line: 5, Text: "a.b.Rows" }], "It is not");
        });
        Odd("a name with spaces gets quotes where it goes", G + "  sequence \"Do it\" id=q1 {\n    step a id=s1\n    step b id=s2 {\n      after a on=success\n      bind x from=a.Rows\n    }\n  } // Do it\n}\n", e => e.Move("s2", new GraphSpot("g1")), G + "  sequence \"Do it\" id=q1 {\n    step a id=s1\n  } // Do it\n  step b id=s2 {\n    after \"Do it\" on=success\n    bind x from=\"Do it.a.Rows\"\n  }\n}\n");
        Odd("names with a \\ or a quote in them keep their meaning", G + "  step \"\\\\x\" id=s1\n  step b id=s2 {\n    after \"\\\\x\" on=success\n  }\n}\n", e => e.Rename("s1", "n1"), G + "  step \"n1\" id=s1\n  step b id=s2 {\n    after \"n1\" on=success\n  }\n}\n");
        cases.Run("C# that names a step through its container is in the result", () =>
        {
            const string code = G + "  sequence a-b id=q1 {\n    step c id=s1\n    step d id=s2 {\n      bind x value=\"c.Rows + x.c.Rows + cc.Rows\"\n    }\n  } // a-b\n  step e id=s3 {\n    bind x value=\"aB.c.Rows\"\n    bind y value=\"list[..aB?.c.Rows]\"\n    bind z value=\"x.aB.c + c.Rows + aB.cc\"\n    /- bind off value=\"aB.c.Rows\"\n  }\n}\n";
            void Lists(string what, Func<GraphEditor, GraphEditResult> edit, params int[] lines)
            {
                var editor = new GraphEditor(KdlText.Encode(code), Ids());
                var found = edit(editor).InCode;
                Check.That(found.Select(place => place.Line).SequenceEqual(lines), $"{what} lists: {string.Join(", ", found)}\n{editor.Text}");
                foreach (var place in found) Check.That(editor.Text.Split('\n')[place.Line - 1].Contains(place.Text), $"{what}: the line is not the one of {place}");
            }
            Lists("A rename of the step", e => e.Rename("s1", "f"), 5, 9, 10);
            Lists("A rename of the container", e => e.Rename("q1", "f"), 9, 10, 11);
            // The c in line 11 meant nothing in this file before, and now finds the step.
            Lists("A move out", e => e.Move("s1", new GraphSpot("g1", First: true)), 9, 10, 11);
            Lists("A move of the reader", e => e.Move("s2", new GraphSpot("g1", First: true)), 3);
            Lists("A wrap", e => e.Wrap(["s1"], Sequence("w")), 7, 11, 12);
            Lists("An unwrap", e => e.Unwrap("q1"), 7, 8, 9);
            Lists("A delete", e => e.Delete("s1"), 4, 8, 9);
            Lists("A paste", e => e.Paste(new GraphSpot("g1"), e.Copy(["q1"])), 17);
            Lists("A setting", e => e.SetSetting(A("s1", "to"), NewValue.Text("x")));
            Lists("A note", e => e.SetNote(new GraphAddress("s1"), "c"));
        });
        const string Q = "\"\"\"";
        Odd("a text with escaped line ends gets the value that was asked for", G + $"  step a id=s1 {{\n    query {Q}\n      SELECT 1\\nFROM a \\\n        JOIN b\n      WHERE x = 1\n      {Q}\n  }}\n}}\n", e =>
        {
            const string asked = "SELECT 1\nFROM a LEFT JOIN c\nWHERE x = 1";
            Check.That(Value(e, "s1", "query") == asked.Replace("LEFT JOIN c", "JOIN b"), "The text is read wrongly");
            e.SetSetting(A("s1", "query"), NewValue.Text(asked));
            Check.That(Value(e, "s1", "query") == asked, "It got another value: " + Value(e, "s1", "query"));
        }, G + $"  step a id=s1 {{\n    query {Q}\n      SELECT 1\n      FROM a LEFT JOIN c\n      WHERE x = 1\n      {Q}\n  }}\n}}\n");
        Odd("a text whose last line begins with an escaped line end moves as a whole", G + $"  sequence b id=q1 {{\n    step a id=s1 {{\n      query {Q}\n          one\n    two\n  \\\n      {Q}\n    }}\n    step c id=s2\n  }} // b\n}}\n", e =>
        {
            var before = Value(e, "s1", "query");
            Check.That(before == "        one\n  two", "The text is read wrongly");
            e.Wrap(["s1"], Sequence("w"));
            Check.That(Value(e, "s1", "query") == before, "The wrap gave it another value: " + Value(e, "s1", "query"));
            e.Undo();
            e.Move("s1", new GraphSpot("g1"));
            Check.That(Value(e, "s1", "query") == before, "The move gave it another value: " + Value(e, "s1", "query"));
        }, G + $"  sequence b id=q1 {{\n    step c id=s2\n  }} // b\n  step a id=s1 {{\n    query {Q}\n          one\n    two\n  \\\n      {Q}\n  }}\n}}\n");
        cases.Run("20000 texts with escapes take a new value, and keep theirs when they move", () =>
        {
            var random = new Random(11);
            string[] bits = ["\\\n", "\\\n      ", "\\ ", "\\n", "\\\\", "\\s", "\\\"", "\n      ", "\n      ", "\n        ", "\n   ", "\n", " ", "a", "b", "\t"];
            int read = 0, some = 0;
            for (var i = 0; i < 20_000; i++)
            {
                var space = new string(' ', random.Next(4) * 2);
                var written = $"{Q}\n{space}" + string.Concat(Enumerable.Range(0, random.Next(1, 10)).Select(_ => bits[random.Next(bits.Length)])) + (random.Next(3) == 0 ? $"\n{space}\\\n   {Q}" : $"\n{space}{Q}");
                var text = G + $"  sequence b id=q1 {{\n    step a id=s1 {{\n      query {written}\n    }}\n  }} // b\n}}\n";
                GraphEditor editor;
                try { editor = new GraphEditor(KdlText.Encode(text), Ids()); } catch (KdlException) { continue; }
                read++;
                var was = Value(editor, "s1", "query");
                foreach (var edit in new Action[] { () => editor.Move("s1", new GraphSpot("g1")), () => editor.Wrap(["s1"], Sequence("w")), () => editor.Unwrap("q1") })
                {
                    edit();
                    Check.That(Value(editor, "s1", "query") == was, $"The text moved to another value:\n{text}\n{editor.Text}");
                    editor.Undo();
                }
                var lines = was.Split('\n').ToList();
                var at = random.Next(lines.Count);
                if (random.Next(3) == 0) lines.Insert(at, "new"); else if (random.Next(3) == 0 && lines.Count > 1) lines.RemoveAt(at); else lines[at] += "c";
                var asked = string.Join('\n', lines);
                editor.SetSetting(A("s1", "query"), NewValue.Text(asked));
                Check.That(Value(editor, "s1", "query") == asked, $"The text got another value than {asked}:\n{text}\n{editor.Text}");
                if (asked.Contains('\n') && editor.Text.Contains('\\')) some++;
                editor.Undo();
                Check.That(editor.Text == text, "The undo gave another text");
            }
            Console.WriteLine($"Texts with escapes: {read} could be read, {some} kept some of their escapes");
            Check.That(read > 5000 && some > 1000, "Too few texts could be read to say anything");
        });
        Odd("a problem that was there before does not stop an edit", G + "  sequence a id=q1 {\n    step b id=s1 {\n      after c\n    }\n    step c id=s2 {\n      after b\n    }\n  } // a\n}\n", e => { Check.That(e.Graph.Problems.Count == 1, "There is no circle"); e.Rename("q1", "d"); }, G + "  sequence d id=q1 {\n    step b id=s1 {\n      after c\n    }\n    step c id=s2 {\n      after b\n    }\n  } // d\n}\n");
        cases.Run("no word of a caller can end a line or a block", () =>
        {
            const string bad = "x }\"; y {";
            var editor = new GraphEditor(KdlText.Encode(G + "  step a id=s1\n  step b id=s2\n}\n"), Ids());
            editor.Connect("s1", "s2", bad);
            editor.SetSetting(A("s2", bad, bad), NewValue.Word(bad));
            editor.SetProperty(new GraphAddress("s2"), bad, NewValue.Word(bad));
            editor.Add(new GraphSpot("g1"), new NewItem(bad, null, [(bad, NewValue.Word(bad))], [new(bad, bad, NewValue.Text(bad))]));
            Check.That(editor.Graph.Root.Items.Count == 3 && editor.Graph.Item("s2").Settings.Count == 2 && editor.Graph.Item("new1").Word == bad, editor.Text);
        });
        Odd("a name with a line end in it does not break the closing line", G + "  sequence \"a\\nb\" id=q1\n}\n", e => e.Add(new GraphSpot("q1"), new NewItem("st\rep", "x", [], [])), G + "  sequence \"a\\nb\" id=q1 {\n    \"st\\rep\" x id=new1 {\n    } // x\n  } // a b\n}\n");
        Odd("a word with a line end in it does not break the closing line", G + "}\n", e => e.Add(new GraphSpot("g1"), new NewItem("st\rep", null, [], [new("to", null, NewValue.Word("y"))])), G + "  \"st\\rep\" id=new1 {\n    to y\n  } // st ep\n}\n");
        cases.Run("two steps on one line are read but not edited", () =>
        {
            var editor = new GraphEditor(KdlText.Encode("graph g id=g1 {\n  step a id=s1; step b id=s2 { to \"x\"; }\n}\n"));
            Check.That(Check.Throws<GraphEditException>(() => editor.Delete("s2"), "The delete").Message.StartsWith("Line 2, column 17:", StringComparison.Ordinal), "The place is wrong");
            editor.SetSetting(A("s2", "to"), NewValue.Text("y"));
            Check.That(editor.Text == "graph g id=g1 {\n  step a id=s1; step b id=s2 { to \"y\"; }\n}\n", editor.Text);
        });
    }

    /// <summary>What an unwrap does with the wires of a container, and what a loop, a lane and a copy need. A review found these.</summary>
    static void Leftovers(Cases cases, string start, Action<string, string, Action<GraphEditor>, string> odd)
    {
        odd("the note of a container's wire goes along with it to the first step inside", start + "  step a id=s1\n  step b id=s2\n  sequence q id=q1 {\n    title \"Q\"\n    // The list must be complete.\n    // Ask Kari.\n    after a on=success\n    after b on=any // not the result\n    step c id=s3\n    step d id=s4\n  } // q\n}\n", e => e.Unwrap("q1"),
            start + "  step a id=s1\n  step b id=s2\n  step c id=s3 {\n    // The list must be complete.\n    // Ask Kari.\n    after a on=success\n    after b on=any // not the result\n  }\n  step d id=s4 {\n    after a on=success\n    after b on=any // not the result\n  }\n}\n");
        odd("an unwrapped container without steps of its own leaves the order around it", start + "  step a id=s1\n  step b id=s2\n  sequence sw id=w1 {\n    // Not before a.\n    after a on=success // first a\n    after b on=any\n    finally {\n      step c id=s3\n    }\n  } // sw\n  step d id=s4 {\n    // Last.\n    after sw on=success // then d\n  }\n}\n", e => e.Unwrap("w1"),
            start + "  step a id=s1\n  step b id=s2\n  step d id=s4 {\n    // Not before a.\n    // Last.\n    after a on=success // first a // then d\n    after b on=any\n  }\n}\n");
        odd("a wire past an empty container is not written twice", start + "  step a id=s1\n  sequence b id=q1 {\n    after a on=success\n  } // b\n  step c id=s2 {\n    after a on=success\n    after b on=success\n  }\n  step d id=s3 {\n    after b on=success\n  }\n}\n", e => e.Unwrap("q1"),
            start + "  step a id=s1\n  step c id=s2 {\n    after a on=success\n  }\n  step d id=s3 {\n    after a on=success\n  }\n}\n");
        odd("a lane without braces gets them with its first step", start + "  sequence q id=q1 {\n    step a id=s1\n    finally\n  } // q\n  step b id=s2\n}\n", e => { e.Add(new GraphSpot("q1", "finally"), new NewItem("step", "c", [], [])); e.Move("s2", new GraphSpot("q1", "finally")); }, start + "  sequence q id=q1 {\n    step a id=s1\n    finally {\n      step c id=new1\n      step b id=s2\n    }\n  } // q\n}\n");
        odd("an empty lane takes a moved step and a copy", start + "  sequence q id=q1 {\n    step a id=s1\n    catch {}\n    finally\n  } // q\n  step b id=s2\n}\n", e => { e.Move("s2", new GraphSpot("q1", "catch")); e.Paste(new GraphSpot("q1", "finally"), e.Copy(["s1"])); }, start + "  sequence q id=q1 {\n    step a id=s1\n    catch {\n      step b id=s2\n    }\n    finally {\n      step a2 id=new1\n    }\n  } // q\n}\n");
        odd("a copy of a container with spaces in its name gets a name like it", start + "  sequence \"Do it\" id=q1 {\n    step a id=s1\n  } // Do it\n}\n", e => e.Paste(new GraphSpot("g1"), e.Copy(["q1"])), start + "  sequence \"Do it\" id=q1 {\n    step a id=s1\n  } // Do it\n  sequence \"Do it2\" id=new1 {\n    step a2 id=new2\n  } // Do it2\n}\n");
        odd("a copy of a container with a line end in its name keeps its closing line", start + "  sequence \"a\\nb\" id=q1 {\n  }\n}\n", e => e.Paste(new GraphSpot("g1"), e.Copy(["q1"])), start + "  sequence \"a\\nb\" id=q1 {\n  }\n  sequence \"\"\"\na\nb2\n\"\"\" id=new1 {\n  } // a b2\n}\n");
        odd("a deleted step gives on its order and its rows, each by itself", "blueprint g id=g1 {\n  step a id=s1\n  step b id=s2 {\n    after a on=any\n    in rows from=a.rows\n  }\n  step c id=s3 {\n    // Then c.\n    after b on=success\n    in data from=b.rows\n  }\n}\n", e => e.Delete("s2"),
            "blueprint g id=g1 {\n  step a id=s1\n  step c id=s3 {\n    // Then c.\n    after a on=any\n    in data from=a.rows\n  }\n}\n");
        odd("loose comments of a container with nothing but lanes lose one level", start + "  sequence q id=q1 {\n    // loose\n\n    /- step off id=s9 {\n      to x\n    }\n    finally {\n      step a id=s1\n    }\n  } // q\n}\n", e => e.Unwrap("q1"), start + "  // loose\n\n  /- step off id=s9 {\n    to x\n  }\n}\n");
        odd("a loose comment that is alone in a container loses one level", start + "  sequence q id=q1 {\n\n    // loose\n  } // q\n}\n", e => e.Unwrap("q1"), start + "\n  // loose\n}\n");
        // The next cases are for shapes that the sample does not have, so the random edits do not meet them.
        const string local = "    format json {\n      rows orders at=x\n      rows lines at=y {\n        parent OrderId from=orders.Id\n      }\n    }\n  }\n";
        const string wired = "  step orders id=s1\n  step read id=s2 {\n    after orders on=success\n    bind x from=orders.Id\n    undoes orders\n" + local + "}\n";
        odd("a wire and a value beside rows with the same name still mean the step", start + wired, e => e.Rename("s1", "c"), start + wired.Replace("step orders", "step c").Replace("after orders", "after c").Replace("bind x from=orders", "bind x from=c").Replace("undoes orders", "undoes c"));
        odd("a wire beside rows with the same name goes with its step", start + wired, e => { Check.That(e.Delete("s1").Broken.Count == 2, "The value and the undoes are not in the result"); }, start + wired.Replace("  step orders id=s1\n", "").Replace("    after orders on=success\n", ""));
        const string rows = "blueprint g id=g1 {\n  step orders id=s1\n  step read id=s2 {\n    in rows from=orders.rows\n" + local + "}\n";
        odd("a row wire beside rows with the same name still means the step", rows, e => e.Rename("s1", "c"), rows.Replace("step orders", "step c").Replace("from=orders.rows", "from=c.rows"));
        odd("rows directly in a step know each other", start + "  step orders id=s1\n  step read id=s2 {\n    rows orders at=x\n    rows lines at=y {\n      parent OrderId from=orders.Id\n    }\n  }\n}\n", e => e.Rename("s1", "c"), start + "  step c id=s1\n  step read id=s2 {\n    rows orders at=x\n    rows lines at=y {\n      parent OrderId from=orders.Id\n    }\n  }\n}\n");
        cases.Run("a wire beside rows with the same name is not drawn twice, and not in a circle", () =>
        {
            var editor = new GraphEditor(KdlText.Encode(start + wired), Ids());
            Check.That(Check.Throws<GraphEditException>(() => editor.Connect("s1", "s2"), "The second wire").Message.Contains("already comes after"), "It says something else");
            Check.That(Check.Throws<GraphEditException>(() => editor.Connect("s2", "s1"), "The circle").Message.Contains("circle"), "It says something else");
        });
        const string nothing = "  step a id=s1\n  step b id=s2 {\n    after gone on=success\n  }\n";
        const string box = "  sequence q id=q1 {\n    after lost on=any\n    step d id=s4\n  } // q\n";
        odd("a wire that names nothing stays as it is when a step moves", start + nothing + "  step c id=s3\n" + box + "}\n", e => e.Move("s3", new GraphSpot("q1")), start + nothing + box.Replace("  } // q", "    step c id=s3\n  } // q") + "}\n");
        odd("a wire that names nothing stays as it is in a wrap", start + nothing + "}\n", e => e.Wrap(["s2"], Sequence("w")), start + "  step a id=s1\n  sequence w id=new1 {\n    step b id=s2 {\n      after gone on=success\n    }\n  } // w\n}\n");
        odd("a wire that names nothing goes to the first step inside in an unwrap", start + nothing + box + "}\n", e => e.Unwrap("q1"), start + nothing + "  step d id=s4 {\n    after lost on=any\n  }\n}\n");
        odd("a wire past a deleted step keeps its condition beside another one", start + "  step a id=s1\n  step b id=s2 {\n    after a on=success\n  }\n  step c id=s3 {\n    after b on=success\n    after a on=any\n  }\n}\n", e => e.Delete("s2"), start + "  step a id=s1\n  step c id=s3 {\n    after a on=success\n    after a on=any\n  }\n}\n");
        odd("a wire past a deleted step is not written twice", start + "  step a id=s1\n  step b id=s2 {\n    after a on=any\n  }\n  step c id=s3 {\n    after b on=success\n    after a on=any\n  }\n}\n", e => e.Delete("s2"), start + "  step a id=s1\n  step c id=s3 {\n    after a on=any\n  }\n}\n");
        odd("a wire past an empty container keeps its condition beside another one", start + "  step a id=s1\n  sequence b id=q1 {\n    after a on=success\n  } // b\n  step c id=s2 {\n    after a on=any\n    after b on=success\n  }\n}\n", e => e.Unwrap("q1"), start + "  step a id=s1\n  step c id=s2 {\n    after a on=any\n    after a on=success\n  }\n}\n");
        odd("two inputs may take the same rows after a delete", "blueprint g id=g1 {\n  step a id=s1\n  step b id=s2 {\n    in rows from=a.rows\n  }\n  step c id=s3 {\n    in left from=a.rows\n    in right from=b.rows\n  }\n}\n", e => e.Delete("s2"), "blueprint g id=g1 {\n  step a id=s1\n  step c id=s3 {\n    in left from=a.rows\n    in right from=a.rows\n  }\n}\n");
        foreach (var (what, line) in new[] { ("step", "step \"a.b\" id=s1"), ("container", "sequence \"a.b\" id=s1"), ("parameter", "parameter \"a.b\"") })
            cases.Run($"a name with a dot is a problem, and no edit is made: {what}", () =>
            {
                var text = start + $"  {line}\n  step a id=s2\n  step c id=s3 {{\n    after \"a.b\" on=success\n  }}\n}}\n";
                var editor = new GraphEditor(KdlText.Encode(text), Ids());
                foreach (var edit in new Action[] { () => editor.Rename("s2", "d"), () => editor.Delete("s2"), () => editor.Connect("s2", "s3"), () => editor.Move("s3", new GraphSpot("g1")), () => editor.Copy(["s2"]) })
                    Check.That(Check.Throws<GraphEditException>(edit, "The edit").Message.StartsWith("Line 2: the name a.b has a dot", StringComparison.Ordinal), "It says something else");
                Check.That(editor.Text == text, "A refused edit changed the text");
            });
        cases.Run("no edit can add a name with a dot", () =>
        {
            var editor = new GraphEditor(KdlText.Encode(start + "  step a id=s1\n}\n"), Ids());
            Check.Throws<GraphEditException>(() => editor.Add(new GraphSpot("g1"), new NewItem("step", null, [("", NewValue.Text("a.b"))], [])), "The step");
            Check.Throws<GraphEditException>(() => editor.SetSetting(A("g1", "var", "a.b"), NewValue.Number("1")), "The variable");
        });
        cases.Run("a value that finds another variable with the same name is in the result", () =>
        {
            var text = start + "  sequence p id=q1 {\n    var low value=1\n    var total value=0\n    step w id=s1 {\n      bind y from=low\n      bind z value=\"low + 1\"\n      into total\n    }\n    step k id=s2\n    catch {\n      step c id=s3 {\n        bind y from=low\n      }\n    }\n  } // p\n  sequence r id=q2 {\n    var low value=2\n    var total value=0\n    step v id=s8\n    finally {\n      step f id=s9\n    }\n  } // r\n}\n";
            void Lists(string what, Func<GraphEditor, GraphEditResult> edit, string[] broken, string[] code)
            {
                var editor = new GraphEditor(KdlText.Encode(text), Ids());
                var result = edit(editor);
                Check.That(result.Broken.Select(place => $"{place.What} {place.Text}").SequenceEqual(broken) && result.InCode.Select(place => place.Text).SequenceEqual(code), $"{what} lists: {string.Join(", ", result.Broken)} | {string.Join(", ", result.InCode)}\n{editor.Text}");
                foreach (var place in result.Broken) Check.That(editor.Text.Split('\n')[place.Line - 1].EndsWith(place.Text, StringComparison.Ordinal), $"{what}: the line is not the one of {place}");
            }
            Lists("A move", e => e.Move("s1", new GraphSpot("q2")), ["bind of w low", "into of w total"], ["low + 1"]);
            Lists("A move into a lane", e => e.Move("s1", new GraphSpot("q2", "finally")), ["bind of w low", "into of w total"], ["low + 1"]);
            Lists("A move out of a lane", e => e.Move("s3", new GraphSpot("q2")), ["bind of c low"], []);
            Lists("A move out", e => e.Move("s1", new GraphSpot("g1")), ["bind of w low", "into of w total"], ["low + 1"]);
            Lists("A move inside", e => e.Move("s1", new GraphSpot("q1", "catch")), [], []);
            Lists("A wrap", e => e.Wrap(["s1"], Sequence("w1")), [], []);
            Lists("A move of the container", e => e.Move("q1", new GraphSpot("g1")), [], []);
            Lists("A new name for the variable", e => e.RenameDeclaration(A("q1", "var", "low"), "least"), [], ["low + 1"]);
        });
        const string loop = "  for-each order in=\"x\" id=l1 {\n    step read id=s1 {\n      bind a from=order.lines\n      bind b from=lines.Rows\n    }\n    step lines id=s2\n    step last id=s3 {\n      undoes order.lines\n    }\n  } // order\n  step out id=s4 {\n    bind c from=order.lines.Rows\n  }\n}\n";
        odd("a field of a loop's item is not taken for a step of the loop in a rename", start + loop, e => Check.That(e.Rename("s2", "load").Broken.Count == 0, "Something is broken"), start + loop.Replace("step lines", "step load").Replace("from=lines", "from=load").Replace("undoes order.lines", "undoes order.load").Replace("order.lines.Rows", "order.load.Rows"));
        odd("a field of a loop's item is not taken for a step of the loop in a wrap", start + loop, e => Check.That(e.Wrap(["s2"], Sequence("w")).Broken.Count == 0, "Something is broken"),
            start + loop.Replace("    step lines id=s2\n", "    sequence w id=new1 {\n      step lines id=s2\n    } // w\n").Replace("from=lines", "from=w.lines").Replace("undoes order.lines", "undoes w.lines").Replace("order.lines.Rows", "order.w.lines.Rows"));
        odd("a loop's new name goes to its item and to the way in from outside", start + loop, e => e.Rename("l1", "sale"), start + loop.Replace("order", "sale"));
        cases.Run("a field of a loop's item that finds a step after a move or a paste is in the result", () =>
        {
            foreach (var paste in new[] { false, true })
            {
                var editor = new GraphEditor(KdlText.Encode(start + loop), Ids());
                var result = paste ? editor.Paste(new GraphSpot("g1"), editor.Copy(["s1"])) : editor.Move("s1", new GraphSpot("g1"));
                var name = paste ? "read2" : "read";
                // The rows of the step can be named from there, the item cannot.
                Check.That(result.Broken.Select(place => $"{place.What} {place.Text}").SequenceEqual([$"bind of {name} order.lines"]) && editor.Text.EndsWith("bind a from=order.lines\n    bind b from=order.lines.Rows\n  }\n}\n", StringComparison.Ordinal), $"{string.Join(", ", result.Broken)}\n{editor.Text}");
            }
        });
        const string nested = "  for-each day in=\"x\" id=l1 {\n    for-each order in=\"y\" id=l2 {\n      step read id=s1 {\n        bind a from=order.lines\n      }\n      step lines id=s2\n    } // order\n  } // day\n";
        odd("a field of an inner loop's item stays as it is when its step leaves both loops", start + nested + "}\n", e => Check.That(e.Move("s1", new GraphSpot("g1")).Broken is [{ Text: "order.lines" }], "It is not in the result"),
            start + "  for-each day in=\"x\" id=l1 {\n    for-each order in=\"y\" id=l2 {\n      step lines id=s2\n    } // order\n  } // day\n  step read id=s1 {\n    bind a from=order.lines\n  }\n}\n");
        odd("a field of an inner loop's item stays as it is in a copy outside both loops", start + nested + "}\n", e => Check.That(e.Paste(new GraphSpot("g1"), e.Copy(["s1"])).Broken is [{ Text: "order.lines" }], "It is not in the result"),
            start + nested + "  step read2 id=new1 {\n    bind a from=order.lines\n  }\n}\n");
        const string longer = "  sequence q id=q1 {\n    for-each order in=\"y\" id=l2 {\n      step read id=s1 {\n        bind a from=q.order.lines\n      }\n    } // order\n  } // q\n}\n";
        odd("a longer path to a loop's item gets shorter when the loop is wrapped", start + longer, e => Check.That(e.Wrap(["l2"], Sequence("w")).Broken.Count == 0, "Something is broken"),
            start + "  sequence q id=q1 {\n    sequence w id=new1 {\n      for-each order in=\"y\" id=l2 {\n        step read id=s1 {\n          bind a from=order.lines\n        }\n      } // order\n    } // w\n  } // q\n}\n");
        cases.Run("lanes with variables of the same name are not mixed up", () =>
        {
            const string lane = " {\n      var low value=1\n      title from=low\n    }\n";
            var editor = new GraphEditor(KdlText.Encode(start + "  sequence q id=q1 {\n    step a id=s1\n    catch" + lane + "    finally" + lane + "  } // q\n}\n"), Ids());
            Check.That(editor.Rename("s1", "b").Broken.Count == 0, "A value that did not change is in the result");
        });
        cases.Run("a delete is refused if one line names the step and another one", () =>
        {
            var editor = new GraphEditor(KdlText.Encode(start + "  step a id=s1\n  step x id=s2\n  step b id=s3 {\n    after a\n  }\n  step c id=s4 {\n    after b x\n  }\n}\n"));
            Check.That(Check.Throws<GraphEditException>(() => editor.Delete("s3"), "The delete").Message.Contains("names one step"), "It says something else");
        });
        cases.Run("a pasted value that now finds something else is in the result", () =>
        {
            var text = start + "  parameter region\n  sequence p id=q1 {\n    var low\n    step w id=s0\n    catch {\n      step find id=s1\n      step tell id=s2 {\n        bind x from=find.Rows\n        bind y from=low\n        bind z from=region\n        bind v from=w.Rows\n      }\n    }\n  } // p\n  sequence r id=q2 {\n    var low\n    step v id=s8\n    catch {\n      step find id=s3\n    }\n  } // r\n}\n";
            void Lists(string what, GraphEditor from, GraphEditor into, GraphSpot spot, params string[] names)
            {
                var result = into.Paste(spot, from.Copy(["s2"]));
                Check.That(result.Broken.Select(place => place.Text).SequenceEqual(names), $"{what} lists: {string.Join(", ", result.Broken)}\n{into.Text}");
                foreach (var place in result.Broken) Check.That(into.Text.Split('\n')[place.Line - 1].EndsWith("from=" + place.Text, StringComparison.Ordinal) && place.What == $"bind of {into.Graph.Item(result.NewId!).Name}", $"{what}: the place is not the one of {place}");
            }
            GraphEditor Open(string file) => new(KdlText.Encode(file), Ids());
            var one = Open(text);
            Lists("A paste into another lane", one, one, new GraphSpot("q2", "catch"), "find.Rows", "low");
            one = Open(text);
            Lists("A paste beside the step", one, one, new GraphSpot("q1", "catch"));
            one = Open(text);
            Lists("A paste where the names mean nothing", one, one, new GraphSpot("g1"), "find.Rows", "low");
            // In another file a value goes by its name, and the person hears of each one.
            Lists("A paste into another file", Open(text), Open("graph other id=g2 {\n  parameter region\n  step find id=s1x\n}\n"), new GraphSpot("g2"), "find.Rows", "low", "region", "w.Rows");
        });
        cases.Run("a step that leaves its loop is in the result with what names the loop's item", () =>
        {
            var editor = new GraphEditor(KdlText.Encode(Night), Ids());
            void Lists(string what, GraphEditResult result, string broken, string code)
            {
                var found = string.Join(", ", result.Broken.Select(place => $"{place.What} {place.Text}")) + " | " + string.Join(", ", result.InCode.Select(place => place.What));
                Check.That(found == broken + " | " + code, $"{what} lists: {found}");
            }
            Lists("A move out of the loop over tills", editor.Move("st4r7", new GraphSpot("q6t9s")), "", "path of read-till");
            Lists("A move that stays outside", editor.Move("st4r7", new GraphSpot("q6t9s", Behind: "sj2f9")), "", "");
            Lists("A move out of the loop over shops", editor.Move("sp1n6", new GraphSpot("g4n8c2vb")), "connection of ping shop.Server", "");
            Lists("A rename afterwards", editor.Rename("sp1n6", "ping-one"), "", "");
            Lists("A move back", editor.Move("sp1n6", new GraphSpot("l7r3x")), "connection of ping-one shop.Server", "");
            Lists("A paste outside", editor.Paste(new GraphSpot("g4n8c2vb"), editor.Copy(["sp1n6"])), "connection of ping-one-2 shop.Server", "");
            Lists("A wrap inside the loop", editor.Wrap(["sp1n6"], Sequence("around")), "", "");
        });
    }

    /// <summary>What an edit must leave alone, and what it must say. The random small graphs look for the same without a list of cases.</summary>
    static void Meanings(Cases cases, string start, Action<string, string, Action<GraphEditor>, string> odd)
    {
        static string Said(IEnumerable<GraphPlace> places) => string.Join(", ", places.Select(place => $"{place.Line} {place.What}: {place.Text}"));
        void Lists(string what, string text, Func<GraphEditor, GraphEditResult> edit, string broken = "", string code = "", string wires = "", string gone = "") => cases.Run("the result says " + what, () =>
        {
            var result = edit(new GraphEditor(KdlText.Encode(text), Ids()));
            var found = new[] { Said(result.Broken), Said(result.InCode), Said(result.NewWires), Said(result.Gone) };
            Check.That(found.SequenceEqual([broken, code, wires, gone]), string.Join(" | ", found));
        });

        foreach (var (what, behind) in new[] { ("a block comment", " /* keep me */"), ("a block comment over two lines", " /* keep\n  me */"), ("a semicolon", ";"), ("a semicolon and a block comment", " ; /* keep me */") })
        {
            string Box(string name, string end) => start + $"  sequence {name} id=q1 {{\n    step a id=s1\n  }}{behind}{end}\n}}\n";
            odd($"a closing line with only {what} gets the name behind it, and keeps it up to date", Box("q", ""), e => { foreach (var name in new[] { "r", "t" }) Check.That(e.Rename("q1", name) is { Gone.Count: 0 }, "Something is gone"); }, Box("t", " // t"));
        }
        foreach (var last in new[] { "// loose", "/* loose */" })
            odd($"{last} at the end of an unwrapped container is not the note of the next step", start + $"  sequence q id=q1 {{\n    step a id=s1\n    {last}\n  }} // q\n  step b id=s2\n}}\n", e => e.Unwrap("q1"), start + $"  step a id=s1\n  {last}\n\n  step b id=s2\n}}\n");

        const string load = "  sequence load id=l1 {\n    step count id=c1\n    step write id=w1 {\n      bind rows from=load.count.Rows\n    }\n    dataflow f id=f1 {\n      stage keep id=k1\n    } // f\n    dataflow f2 id=f2 {\n      step read id=r1 {\n        in rows from=load.f.keep\n      }\n    } // f2\n  } // load\n";
        const string other = "  step other id=o1\n", more = "  step more id=m1\n", box = "  sequence box id=b1 {\n  } // box\n";
        odd("a longer path elsewhere stays as it is in a move into a container", start + load + other + more + box + "}\n", e => e.Move("o1", new GraphSpot("b1")), start + load + more + "  sequence box id=b1 {\n    step other id=o1\n  } // box\n}\n");
        odd("a longer path elsewhere stays as it is in a move beside", start + load + other + more + box + "}\n", e => e.Move("m1", new GraphSpot("g1", Behind: "l1")), start + load + more + other + box + "}\n");
        odd("a longer path elsewhere stays as it is in a wrap", start + load + other + more + box + "}\n", e => e.Wrap(["o1"], Sequence("w")), start + load + "  sequence w id=new1 {\n    step other id=o1\n  } // w\n" + more + box + "}\n");
        odd("a longer path elsewhere stays as it is in an unwrap", start + load + other + more + box + "}\n", e => e.Unwrap("b1"), start + load + other + more + "}\n");

        const string prep = "  sequence prep id=p1 {\n    step switch id=sw\n    step settings id=set2\n  } // prep\n  if \"x\" id=if1 {\n    step settings id=set1\n";
        odd("a longer path that still finds its step moves as it is", start + prep + "    step s id=s1 {\n      restart-if-changed prep.switch settings\n    }\n  } // if\n}\n", e => Check.That(e.Move("s1", new GraphSpot("p1")).Broken is [{ Line: 6, Text: "settings" }], "The second name is not in the result"),
            start + prep.Replace("  } // prep\n", "    step s id=s1 {\n      restart-if-changed prep.switch settings\n    }\n  } // prep\n") + "  } // if\n}\n");
        odd("two names on one line are looked at one by one", start + prep + "    step s id=s1 {\n      restart-if-changed settings prep.switch.x settings\n    }\n    step t id=t1\n  } // if\n}\n", e => Check.That(e.Rename("sw", "turn").Broken.Count == 0, "Something is broken"),
            start + prep.Replace("step switch", "step turn") + "    step s id=s1 {\n      restart-if-changed settings prep.turn.x settings\n    }\n    step t id=t1\n  } // if\n}\n");
        var attach = start + "  step orders id=s1\n  step mail id=s2 {\n    attach a {\n      rows orders\n      column Total from=orders.Total\n    }\n    attach b {\n      column Total from=orders.Total\n    }\n  }\n}\n";
        Lists("which of two like values lost its step", attach, e => e.Delete("s1"), "8 column of mail: orders.Total");
        var hidden = start + "  step top id=o1\n  sequence a id=q1 {\n    step t id=t1\n    catch {\n      step t id=t2\n      step r id=r1 {\n        bind x from=a.t.Rows\n      }\n    }\n  } // a\n  sequence b id=q2 {\n  } // b\n}\n";
        odd("a longer path that goes round a hidden name stays as it is", hidden, e => Check.That(e.Move("o1", new GraphSpot("q2")).Broken.Count == 0, "Something is broken"), hidden.Replace("  step top id=o1\n", "").Replace("  } // b", "    step top id=o1\n  } // b"));
        odd("a new path goes round a hidden name", hidden, e => Check.That(e.Rename("q1", "z").Broken.Count + e.Wrap(["q1"], Sequence("w")).Broken.Count == 0, "Something is broken"),
            start + "  step top id=o1\n  sequence w id=new1 {\n    sequence z id=q1 {\n      step t id=t1\n      catch {\n        step t id=t2\n        step r id=r1 {\n          bind x from=z.t.Rows\n        }\n      }\n    } // z\n  } // w\n  sequence b id=q2 {\n  } // b\n}\n");
        var near = start + "  sequence f id=q1 {\n    step c id=s1\n    step d id=s3\n  } // f\n  step e id=s2 {\n    attach a {\n      rows c\n      column x from=f.c.x\n    }\n  }\n}\n";
        odd("a new path is not one that the statement knows as its own rows", near, e => Check.That(e.Unwrap("q1").Broken is [{ Text: "f.c.x" }], "It is not in the result"), near.Replace("  sequence f id=q1 {\n    step c id=s1\n    step d id=s3\n  } // f\n", "  step c id=s1\n  step d id=s3\n"));

        cases.Run("a new name is refused if a statement would take it for its own rows", () =>
        {
            foreach (var id in new[] { "q1", "" })
            {
                var text = start + $"  {(id == "" ? "var c value=1" : "step c id=q1")}\n  step e id=s2 {{\n    attach a {{\n      rows d\n      column x from=c.x\n    }}\n  }}\n}}\n";
                var editor = new GraphEditor(KdlText.Encode(text), Ids());
                Check.That(Check.Throws<GraphEditException>(() => _ = id == "" ? editor.RenameDeclaration(A("g1", "var", "c"), "d") : editor.Rename(id, "d"), "The rename").Message.Contains("would mean the rows d"), "It says something else");
                Check.That(editor.Text == text, "A refused edit changed the text");
            }
        });

        var order = start + "  sequence box id=q1 {\n    // Its own note.\n    title \"T\"\n    step a id=s1\n    step b id=s2 {\n      after a on=success\n    }\n    catch {\n      step c id=s3\n    }\n  } // box\n  step alarm id=s4 {\n    after box on=failure\n  }\n}\n";
        Lists("where the wires of an unwrapped container go, and what goes with it", order, e => e.Unwrap("q1"), wires: "7 after of alarm: after b on=failure", gone: "3 comment: // Its own note., 10 step in catch: c, 14 after of alarm: after box on=failure");
        Lists("nothing about the container itself when it is unwrapped in a lane", start + "  sequence box id=q1 {\n    finally {\n      sequence in id=q2 {\n        step c id=s3\n      } // in\n    }\n  } // box\n}\n", e => e.Unwrap("q2"));
        Lists("which wire a move takes away with its note", start + "  step a id=s1\n  sequence q id=q1 {\n    // Why.\n    after a on=success\n    step b id=s2\n  } // q\n}\n", e => e.Move("s1", new GraphSpot("q1")), gone: "4 comment: // Why., 5 after of q: after a on=success");
        Lists("which wires a wrap changes", start + "  step a id=s1\n  step b id=s2 {\n    after a on=any\n  }\n  step c id=s3 {\n    after b on=failure\n  }\n}\n", e => e.Wrap(["s2"], Sequence("w")), wires: "4 after of w: after a on=any, 9 after of c: after w on=failure", gone: "4 after of b: after a on=any, 7 after of c: after b on=failure");
        Lists("what waits for nothing after a delete", start + "  step a id=s1\n  step b id=s2\n  step x id=s5 {\n    after a on=success\n    after b on=success\n  }\n  step c id=s3 {\n    after x on=success\n  }\n}\n", e => e.Delete("s5"), gone: "9 after of c: after x on=success");
        Lists("that a wire which named nothing finds a step", start + "  step b id=s2 {\n    after gone on=success\n    bind x from=gone.Rows\n  }\n}\n", e => e.Add(new GraphSpot("g1"), new NewItem("step", "gone", [], [])), broken: "4 bind of b: gone.Rows", wires: "3 after of b: after gone on=success", gone: "3 after of b: after gone on=success");
        Lists("that a wire has another condition", start + "  step a id=s1\n  step b id=s2 {\n    after a on=success\n  }\n}\n", e => e.SetProperty(A("s2", "after", "a"), "on", NewValue.Word("any")), wires: "4 after of b: after a on=any", gone: "4 after of b: after a on=success");
        Lists("nothing about a rename that reached everything", start + load + "}\n", e => e.Rename("c1", "sum"));
        Lists("which of two like comments is gone", start + "  sequence q id=q1 {\n    // TODO\n    title \"T\"\n    // TODO\n    step a id=s1\n  } // q\n  // TODO\n  step b id=s2\n}\n", e => e.Unwrap("q1"), gone: "3 comment: // TODO");

        var inside = start + "  sequence a id=q1 {\n    step t id=s1\n    step u id=s2 {\n      bind x value=\"a.t.Rows + t.Rows\"\n    }\n  } // a\n}\n";
        Lists("C# that names a step by the longer path", inside.Replace(" + t.Rows", ""), e => e.Rename("s1", "z"), code: "5 bind of u: a.t.Rows");
        Lists("C# with a longer path that another container breaks", inside.Replace(" + t.Rows", ""), e => e.Rename("q1", "z"), code: "5 bind of u: a.t.Rows");
        Lists("nothing about C# with a longer path that still finds its step", inside.Replace(" + t.Rows", ""), e => e.Wrap(["q1"], Sequence("w")));
        Lists("C# in a copy that names something outside it", inside.Replace("a.t.Rows + ", ""), e => e.Paste(new GraphSpot("g1"), e.Copy(["s2"])), code: "9 bind of u2: t.Rows");
        const string flow = "  dataflow f id=f1 {\n    step a id=a1\n    step b id=b1\n    step c id=c1\n    step u id=u1 {\n", fromA = "      in rows from=a.rows\n", fromB = "      in rows from=b.rows\n", fromC = "      in rows from=c.rows\n", end = "    }\n  } // f\n}\n";
        foreach (var (what, id, step, was, now) in new[] { ("the first", "a1", "a", fromA, fromB + fromC), ("the middle", "b1", "b", fromB, fromA + fromC), ("the last", "c1", "c", fromC, fromA + fromB) })
        {
            var line = 7 + "abc".IndexOf(step, StringComparison.Ordinal);
            odd($"a disconnect takes {what} of three row wires into one input, and no other", start + flow + fromA + fromB + fromC + end, e => Check.That(e.Disconnect(id, "u1") is { Broken.Count: 0, NewWires.Count: 0, Gone: [{ } gone] } && gone.Line == line && gone.Text == was.Trim(), "The result says something else"), start + flow + now + end);
            odd($"a delete takes {what} of three row wires into one input, and no other", start + flow + fromA + fromB + fromC + end, e => e.Delete(id), start + flow.Replace($"    step {step} id={id}\n", "") + now + end);
        }
        const string passing = "    step b id=b1 {\n      in rows from=a.rows\n    }\n";
        odd("a deleted step gives on its rows beside other wires into the same input", start + flow.Replace("    step b id=b1\n", passing) + fromB + fromA + fromC + end, e => e.Delete("b1"), start + flow.Replace("    step b id=b1\n", "") + fromA + fromA + fromC + end);

        cases.Run("a paste is refused if a wire comes from a copied step and another one on the same line", () =>
        {
            const string three = "  step a id=s1\n  step b id=s2\n  step c id=s3 {\n    after a b on=success\n  }\n";
            var editor = new GraphEditor(KdlText.Encode(start + three + "}\n"), Ids());
            Check.That(Check.Throws<GraphEditException>(() => editor.Paste(new GraphSpot("g1"), editor.Copy(["s2", "s3"])), "The paste").Message.StartsWith("c has one wire from several steps", StringComparison.Ordinal), "It says something else");
            Check.That(editor.Text == start + three + "}\n", "A refused edit changed the text");
            editor.Paste(new GraphSpot("g1"), editor.Copy(["s3"]));
            Check.That(editor.Text == start + three + "  step c2 id=new1 {\n  }\n}\n", editor.Text);
            editor.Undo();
            editor.Paste(new GraphSpot("g1"), editor.Copy(["s1", "s2", "s3"]));
            Check.That(editor.Text.Contains("    after a2 b2 on=success\n"), editor.Text);
        });
        var scoped = start + "  sequence s id=q1 {\n    var low value=1\n  } // s\n  step a id=s1 {\n    bind x from=s.low\n  }\n}\n";
        Lists("nothing about a value outside, because a variable of a container has no path from there", scoped, e => e.RenameDeclaration(A("q1", "var", "low"), "least"));
        odd("a path from outside that ends like a variable of a container does not name it", scoped, e => e.RenameDeclaration(A("q1", "var", "low"), "least"), scoped.Replace("var low", "var least"));
        // In a map, the name is a column of the rows, or a variable. The example of the design has map Address from=ShipAddress.
        const string rows = "  parameter region type=string\n  step last id=s0\n  dataflow f id=f1 {\n    step price id=s1\n    step load id=s2 {\n      in rows from=price.rows\n", mapped = "      map UnitPrice from=price\n", close = "    }\n  } // f\n}\n";
        Action<GraphEditor> Silent(Func<GraphEditor, GraphEditResult> edit, int wires = 0) => e => Check.That(edit(e) is { Broken.Count: 0, InCode.Count: 0 } result && result.NewWires.Count == wires, "Something is in the result");
        odd("a column in a map with the name of a step stays in a rename", start + rows + mapped + close, Silent(e => e.Rename("s1", "price-line")), start + rows.Replace("step price", "step price-line").Replace("from=price.", "from=price-line.") + mapped + close);
        odd("a column in a map with the name of a step stays in a copy", start + rows + mapped + close, Silent(e => e.Paste(new GraphSpot("f1"), e.Copy(["s1", "s2"]))),
            start + rows + mapped + "    }\n    step price2 id=new1\n    step load2 id=new2 {\n      in rows from=price2.rows\n" + mapped + close);
        odd("a column in a map with the name of a step stays in a wrap", start + rows + "      map Loaded from=last\n" + close, Silent(e => e.Wrap(["s0"], Sequence("w"))),
            start + rows.Replace("  step last id=s0\n", "  sequence w id=new1 {\n    step last id=s0\n  } // w\n") + "      map Loaded from=last\n" + close);
        var maybe = start + rows + "      map Region from=region\n      map Version from=last.Version\n" + close;
        odd("a name in a map that may be a variable stays and is in the result", maybe, e => Check.That(e.RenameDeclaration(A("g1", "parameter", "region"), "area").Broken is [{ Line: 8, Text: "region" }] && e.Rename("s0", "first").Broken is [{ Line: 9, Text: "last.Version" }], "It is not in the result"),
            maybe.Replace("parameter region", "parameter area").Replace("step last", "step first"));
        Lists("that a column in a map now has the name of a variable", start + rows + "      map UnitPrice from=cost\n" + close, e => e.RenameDeclaration(A("g1", "parameter", "region"), "cost"), broken: "8 map of load: cost");
        Lists("the item of a loop in a map outside that loop", start + "  for-each shop in=\"x\" id=l1 {\n    step b id=s2 {\n      map Shop from=shop\n    }\n  } // shop\n}\n", e => e.Move("s2", new GraphSpot("g1")), broken: "5 map of b: shop");

        // The rows that a blueprint takes in come from the blueprint itself.
        const string blueprint = "blueprint clean id=b1 {\n  input rows type=rows\n  step a id=a1 {\n    in rows from=rows\n  }\n}\n";
        odd("the rows of a blueprint's input are connected", blueprint, e => Check.That(e.ConnectRows("b1", "rows", "a1", "more").NewWires is [{ Line: 5, Text: "in more from=rows" }], "The result says something else"), blueprint.Replace("from=rows\n", "from=rows\n    in more from=rows\n"));
        odd("the rows of a blueprint's input are disconnected, and it can go", blueprint, e => { Check.That(e.Disconnect("b1", "a1").Gone is [{ Line: 4 }], "The result says something else"); e.SetSetting(A("b1", "input", "rows"), null); }, blueprint.Replace("    in rows from=rows\n", "").Replace("  input rows type=rows\n", ""));
        odd("a new name of a blueprint's input is not another wire", blueprint, e => Check.That(e.RenameDeclaration(A("b1", "input", "rows"), "lines") is { Broken.Count: 0, NewWires.Count: 0, Gone.Count: 0 }, "Something is in the result"), blueprint.Replace("input rows", "input lines").Replace("from=rows", "from=lines"));
        const string clean = "blueprint clean id=b1 {\n  input rows type=rows\n", first = "  step b id=s1 {\n    in rows from=rows\n  }\n", second = "  step c id=s2 {\n    in more from=b.rows\n  }\n}\n";
        odd("a deleted step gives on the rows of a blueprint's input", clean + first + second, e => Check.That(e.Delete("s1") is { NewWires: [{ Line: 4, Text: "in more from=rows" }], Gone: [{ Line: 7 }], Broken.Count: 0 }, "The result says something else"), clean + second.Replace("b.rows", "rows"));
        odd("a deleted step does not give on a variable as rows", clean.Replace("input rows type=rows", "var rows value=1") + first + second, e => e.Delete("s1"), clean.Replace("input rows type=rows", "var rows value=1") + second.Replace("    in more from=b.rows\n", ""));
        cases.Run("only an input of the blueprint gives rows from outside", () =>
        {
            var editor = new GraphEditor(KdlText.Encode(blueprint.Replace("  step a", "  parameter size type=int\n  step a")), Ids());
            foreach (var output in new[] { "size", "other", null }) Check.That(Check.Throws<GraphEditException>(() => editor.ConnectRows("b1", output, "a1", "more"), "The wire").Message.Contains("cannot name an input"), "It says something else");
        });

        cases.Run("a paste between two versions of one graph goes by the ids", () =>
        {
            const string version = "graph g id=g1 {\n  parameter region type=string\n  step last id=s1\n  step b id=s2 {\n    bind x from=last.V\n    bind y from=region\n  }\n}\n";
            var other = new GraphEditor(KdlText.Encode(version.Replace("last", "first").Replace("step b", "step c")), Ids());
            var result = other.Paste(new GraphSpot("g1"), new GraphEditor(KdlText.Encode(version)).Copy(["s2"]));
            Check.That(other.Text.Contains("  step b id=new1 {\n    bind x from=first.V\n    bind y from=region\n  }\n") && result.Broken.Count == 0, other.Text);
        });
        Lists("which variable a value lost", start + "  var low value=1\n  step a id=s1 {\n    bind x from=low\n    bind y from=other\n  }\n}\n", e => e.SetSetting(A("g1", "var", "low"), null), broken: "3 bind of a: low");
        Lists("nothing about the value that was changed", start + "  step a id=s1\n  step b id=s2 {\n    bind x from=a.Rows\n    bind y from=a.Rows\n  }\n}\n", e => e.SetSetting(A("s2", "bind", "x"), NewValue.From("low")));
    }

    /// <summary>
    /// Two neighbours with one name are a problem of the file, and a wire can only lead to the first. An edit that needs a wire to the
    /// second is refused, because the wire would come from the wrong step.
    /// </summary>
    static void Twins(Cases cases, string start, Action<string, string, Action<GraphEditor>, string> odd)
    {
        void Refused(string what, string text, Action<GraphEditor> edit, string says = "means another one there") => cases.Run("two neighbours with one name: " + what + " is refused", () =>
        {
            var editor = new GraphEditor(KdlText.Encode(text), Ids());
            Check.That(Check.Throws<GraphEditException>(() => edit(editor), "The edit").Message.Contains(says), "It says something else");
            Check.That(editor.Text == text, "A refused edit changed the text");
        });
        const string checks = "  step check id=s1\n  step check id=s2\n", load = "  step load id=s3\n", waits = "  step load id=s3 {\n    after check on=success\n  }\n";
        Refused("a wire from the second", start + checks + load + "}\n", e => e.Connect("s2", "s3"));
        Refused("a wire from a step with the name of a variable", start + "  var check value=1\n  step check id=s2\n" + load + "}\n", e => e.Connect("s2", "s3"));
        odd("two neighbours with one name: a wire from the first is written", start + checks + load + "}\n", e => e.Connect("s1", "s3"), start + checks + waits + "}\n");
        odd("two neighbours with one name: a new name for the second leaves the wire of the first", start + checks + waits + "}\n", e => e.Rename("s2", "check-stock"), start + checks.Replace("check id=s2", "check-stock id=s2") + waits + "}\n");
        Refused("a move that puts the second first", start + checks + waits + "}\n", e => e.Move("s2", new GraphSpot("g1", First: true)));
        Refused("a third one", start + checks + "}\n", e => e.Add(new GraphSpot("g1"), new NewItem("step", "check", [], [])), "is there 3 times");

        const string boxes = "  sequence q id=q1 {\n  } // q\n  sequence q id=q2 {\n  } // q\n", c = "  step c id=s3\n";
        Refused("a move into the second", start + boxes + c + "  step d id=s4 {\n    after c on=success\n  }\n}\n", e => e.Move("s3", new GraphSpot("q2")));
        // The line that the move would write is there already, but it means the first.
        Refused("a move into the second, beside a wire from the first", start + boxes + c + "  step d id=s4 {\n    after c on=success\n    after q on=success\n  }\n}\n", e => e.Move("s3", new GraphSpot("q2")));
        Refused("a wrap with the name of a step that others wait for", start + "  step check id=s1\n  step a id=s2\n  step check id=s5\n  step b id=s3 {\n    after a on=success\n  }\n}\n", e => e.Wrap(["s2"], Sequence("check")));
        odd("a wire past an empty container keeps its place between the others", start + "  step a id=s1\n  step d id=s4\n  step f id=s5\n  sequence b id=q1 {\n    after a on=success\n  } // b\n  step c id=s2 {\n    after b on=success\n    after d on=success\n    after f on=success\n  }\n}\n", e => e.Unwrap("q1"),
            start + "  step a id=s1\n  step d id=s4\n  step f id=s5\n  step c id=s2 {\n    after a on=success\n    after d on=success\n    after f on=success\n  }\n}\n");

        // A wire into a lane is a fault of the file too. In the lane, the name of the step that the wire should go to means another one.
        const string lane = "    catch {\n      step d id=s8\n      step b id=s9 {\n        after a on=success\n      }\n    }\n";
        Refused("an unwrap that sends a wire from a lane to the last step", start + "  sequence a id=q1 {\n    sequence c id=q2 {\n" + lane.Replace("\n", "\n  ")[..^2].Insert(0, "  ") + "    } // c\n    step d id=s1\n  } // a\n}\n", e => e.Unwrap("q1"));
        Refused("an unwrap of an empty container that sends a wire from a lane past it", start + "  sequence c id=q2 {\n    step d id=s1\n    sequence a id=q1 {\n      after d on=success\n    } // a\n" + lane + "  } // c\n}\n", e => e.Unwrap("q1"));
        odd("a step in a lane that waits for its own container goes with the lane in an unwrap", start + "  sequence q id=q1 {\n    step a id=s1\n    catch {\n      step c id=s2 {\n        after q on=success\n      }\n    }\n  } // q\n}\n", e => e.Unwrap("q1"), start + "  step a id=s1\n}\n");

        const string twins = "  sequence a id=q1 {\n    step x id=s1\n    step e id=s2\n  } // a\n  sequence a id=q2 {\n    step e id=s3\n    step f id=s4 {\n      bind v from=a.e\n    }\n  } // a\n";
        odd("two neighbours with one name: a value in a copy still names a step in the first", start + twins + "}\n", e => Check.That(e.Paste(new GraphSpot("g1"), e.Copy(["q2"])).Broken.Count == 0, "Something is broken"),
            start + twins + "  sequence a2 id=new1 {\n    step e2 id=new2\n    step f2 id=new3 {\n      bind v from=a.e\n    }\n  } // a2\n}\n");
        var field = twins.Replace("    step e id=s2\n", "");
        odd("two neighbours with one name: a field in a copy is still one of the first", start + field + "}\n", e => Check.That(e.Paste(new GraphSpot("g1"), e.Copy(["q2"])).Broken.Count == 0, "Something is broken"),
            start + field + "  sequence a2 id=new1 {\n    step e2 id=new2\n    step f2 id=new3 {\n      bind v from=a.e\n    }\n  } // a2\n}\n");
        cases.Run("two neighbours with one name: a value in a copy without a path stays as it is and is in the result", () =>
        {
            var other = new GraphEditor(KdlText.Encode("graph other id=g2 {\n  sequence a id=z1 {\n    step e id=z2\n  } // a\n}\n"), Ids());
            var result = other.Paste(new GraphSpot("g2"), new GraphEditor(KdlText.Encode(start + field + "}\n")).Copy(["q2"]));
            Check.That(other.Text.Contains("      bind v from=a.e\n") && result.Broken is [{ Text: "a.e" }], other.Text);
        });
    }

    /// <summary>A person forgot the id in the text view. No edit may lose such a step, or a wire of it, without a word.</summary>
    static void NoId(Cases cases, string start)
    {
        foreach (var (what, line, inside) in new[]
        {
            ("step", 5, "    // written by hand\n    step b tool=sql.run {\n      after a on=success\n      query \"DELETE FROM t\"\n    }\n"),
            ("step without braces", 4, "    step b tool=sql.run\n"),
            ("step with an empty id", 4, "    step b id=\"\"\n"),
            ("stage", 4, "    stage b\n"),
            ("container", 4, "    sequence b {\n      step c id=s3\n    } // b\n"),
            ("empty container", 4, "    if \"x\" {\n    }\n"),
            ("container that this reader does not know", 4, "    together b {\n      around {\n        step c id=s3\n      }\n    }\n"),
            ("step in a lane", 5, "    finally {\n      step b\n    }\n")
        })
            cases.Run($"without an id there is a problem, and no edit is made: {what}", () =>
            {
                var text = start + "  sequence q id=q1 {\n    step a id=s1\n" + inside + "  } // q\n  step last id=s9\n}\n";
                var editor = new GraphEditor(KdlText.Encode(text), Ids());
                Check.That(editor.Graph.Problems.Any(problem => problem.Text.StartsWith($"Line {line}: ", StringComparison.Ordinal) && problem.Text.EndsWith("has no id", StringComparison.Ordinal)), "The problems are: " + string.Join("; ", editor.Graph.Problems.Select(problem => problem.Text)));
                foreach (var edit in new Action[]
                {
                    () => editor.Unwrap("q1"), () => editor.Wrap(["s1"], Sequence("w")), () => editor.Move("s1", new GraphSpot("g1")), () => editor.Delete("s1"), () => editor.Rename("s1", "c"), () => editor.Connect("q1", "s9"),
                    () => editor.SetSetting(A("s1", "to"), NewValue.Text("x")), () => editor.Copy(["q1"])
                })
                {
                    Check.That(Check.Throws<GraphEditException>(edit, "The edit").Message.Contains("has no id"), "It says something else");
                    Check.That(editor.Text == text, "The refused edit changed the text");
                }
            });
        cases.Run("a graph without an id is a problem, and no edit can add a step without one", () =>
        {
            Check.That(new GraphEditor(KdlText.Encode("graph g {\n  finally {\n    step a\n  }\n}\n")).Graph.Problems.Count == 2, "Not two problems");
            var editor = new GraphEditor(KdlText.Encode(start + "  sequence q id=q1\n}\n"));
            Check.That(Check.Throws<GraphEditException>(() => editor.SetSetting(A("q1", "step", "b"), NewValue.Word("x")), "The setting").Message.Contains("has no id"), "It says something else");
        });
    }

    /// <summary>A Switch has several lanes with one word.</summary>
    static void Lanes(Cases cases, string start)
    {
        var text = start + "  step a id=s1\n  switch \"a.Kind\" id=w1 {\n    case \"a.One\" {\n      step b id=s2\n    }\n    case \"a.Two\" {\n      step c id=s3\n    }\n    otherwise {\n      step d id=s4\n    }\n  } // switch\n  step e id=s5\n}\n";
        cases.Run("steps go into the lane of a Switch that was meant", () =>
        {
            var editor = new GraphEditor(KdlText.Encode(text), Ids());
            editor.Add(new GraphSpot("w1", "case", LaneName: "a.Two"), new NewItem("step", "f", [], []));
            editor.Move("s5", new GraphSpot("w1", "case", "s3", LaneName: "a.Two"));
            Check.That(editor.Text == text.Replace("  step e id=s5\n", "").Replace("      step c id=s3\n", "      step c id=s3\n      step e id=s5\n      step f id=new1\n"), editor.Text);
            while (editor.CanUndo) editor.Undo();
            Check.That(editor.Text == text, "The undo gave another text");
            Check.That(Check.Throws<GraphEditException>(() => editor.Move("s5", new GraphSpot("w1", "case")), "The move").Message.Contains("Say which one"), "It says something else");
            Check.That(Check.Throws<GraphEditException>(() => editor.Move("s5", new GraphSpot("w1", "case", LaneName: "x")), "The move").Message.Contains("has no lane \"case x\""), "It says something else");
        });
        cases.Run("C# of a Switch and its lanes is in the result", () =>
        {
            var editor = new GraphEditor(KdlText.Encode(text), Ids());
            var found = editor.Rename("s1", "z").InCode;
            Check.That(found.Select(place => place.Text).SequenceEqual(["a.Kind", "a.One", "a.Two"]), string.Join(", ", found));
        });
        cases.Run("a problem in a second lane is not taken for the one in the first", () =>
        {
            var editor = new GraphEditor(KdlText.Encode(text.Replace("step b id=s2", "step b id=s2\n      step b id=s6")), Ids());
            Check.That(Check.Throws<GraphEditException>(() => { editor.Rename("s5", "g"); editor.Add(new GraphSpot("w1", "case", LaneName: "a.Two"), new NewItem("step", "b", [], [])); editor.Add(new GraphSpot("w1", "case", LaneName: "a.Two"), new NewItem("step", "b", [], [])); }, "The second b").Message.Contains("there twice"), "It says something else");
        });
    }
}
