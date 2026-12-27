namespace Varia.Proofs.GraphMerge.Tests;

/// <summary>
/// Single cases, most of them two versions that are each right alone. The graph is small, so that each case can be read. A question is
/// looked up by its key and by a word of it, and a file is written down line by line.
/// </summary>
static class CheckTests
{
    const string Small = """"
        // What this graph is for.
        graph day id=g1 {
          var low type=int value=0
          parameter batch-size type=int default=5000

          step first tool=sql.query id=s1 {
            connection warehouse
            query "SELECT 1"
          }
          // Reads the shops.
          step second tool=sql.query id=s2 {
            after first on=success
            connection warehouse // the big one
            bind from-low from=low
            bind version from=first.Version
          }
          sequence box id=q1 {
            after second on=success
            step inner tool=sql.run id=s3 {
              connection warehouse
              query #"""
                SELECT "a"
                  FROM b
                """#
            }
            step later tool=sql.run id=s4 {
              after inner on=success
              table "dbo.Shops"
              path value="inner.Rows + low"
            }
          } // box
          for-each shop in=shops id=l1 {
            after box on=success
            step visit tool=http.call id=s5 {
              address from=shop.Address
            }
          } // shop

          // Nothing after this line.
          step last tool=mail.send id=s6 {
            after shop on=success
          }
        }

        """";

    static readonly string Text = Small.ReplaceLineEndings("\n");
    static string With(params (string, string)[] edits) => Sample.With(Text, edits);

    public static void Run(Cases cases)
    {
        void File(string name, string yours, string theirs, string expected, string? origin = null) => cases.Run(name, () =>
        {
            foreach (var (mine, other) in new[] { (yours, theirs), (theirs, yours) })
            {
                var result = Merger.Merge(origin ?? Text, mine, other);
                Check.That(result.Text != null, $"It asked: {string.Join("\n", result.Questions)}");
                Check.Same(expected, result.Text!, "The merged file");
            }
        });
        // Exactly these questions, by their keys, and the first one says this.
        void Asks(string name, string yours, string theirs, string keys, string says, string? origin = null) => cases.Run(name, () =>
        {
            var result = Merger.Merge(origin ?? Text, yours, theirs);
            var all = string.Join("\n", result.Questions);
            Check.That(result.Text == null, $"It gave a file\n{result.Text}");
            Check.That(string.Join(", ", result.Questions.Select(question => question.Key)) == keys, $"It asked {string.Join(", ", result.Questions.Select(question => question.Key))}\n{all}");
            Check.That(all.Contains(says, StringComparison.Ordinal), $"It does not say \"{says}\"\n{all}");
            Check.That(Merger.Merge(origin ?? Text, theirs, yours).Questions.Select(question => question.Swapped).SequenceEqual(result.Questions), "The other way round it asks something else");
        });

        // --- A name that means something else, although each side is right ---

        var renamed = With(("step first ", "step start "), ("after first on", "after start on"), ("from=first.Version", "from=start.Version"));
        File("renamed, and used in a new value", renamed, With(("    query \"SELECT 1\"\n  }\n", "    query \"SELECT 1\"\n  }\n"), ("      table \"dbo.Shops\"\n", "      table \"dbo.Shops\"\n      bind v from=first.Version\n")),
            Sample.With(renamed, ("      table \"dbo.Shops\"\n", "      table \"dbo.Shops\"\n      bind v from=start.Version\n")));
        Asks("renamed, and used in new C#", renamed, With(("table \"dbo.Shops\"", "table value=\"first.Name\"")), "#s4|table", "In the merged file, the C# first.Name would mean nothing in this file");
        Asks("renamed, and used in a new map", renamed, With(("table \"dbo.Shops\"", "map x from=first.Name")), "#s4|map = Text x", "would mean");
        File("renamed, and the condition of its wire changed", renamed, With(("after first on=success", "after first on=any")), Sample.With(renamed, ("after start on=success", "after start on=any")));
        Asks("renamed, and its old name given to a new step", renamed, With(("  step first tool", "  step fresh tool=x id=s9\n  step first tool"), ("table \"dbo.Shops\"", "table value=\"first.Name\"")), "#s4|table", "C# first.Name");
        File("wrapped, and used in a new value", With(("  step first tool=sql.query id=s1 {\n    connection warehouse\n    query \"SELECT 1\"\n  }\n", "  sequence w id=q9 {\n    step first tool=sql.query id=s1 {\n      connection warehouse\n      query \"SELECT 1\"\n    }\n  } // w\n"), ("after first on", "after w on"), ("from=first.V", "from=w.first.V")),
            With(("      table \"dbo.Shops\"\n", "      table \"dbo.Shops\"\n      bind v from=first.Version\n")),
            With(("  step first tool=sql.query id=s1 {\n    connection warehouse\n    query \"SELECT 1\"\n  }\n", "  sequence w id=q9 {\n    step first tool=sql.query id=s1 {\n      connection warehouse\n      query \"SELECT 1\"\n    }\n  } // w\n"), ("after first on", "after w on"), ("from=first.V", "from=w.first.V"), ("      table \"dbo.Shops\"\n", "      table \"dbo.Shops\"\n      bind v from=w.first.Version\n")));
        Asks("a new variable hides what the other side names", With(("  sequence box id=q1 {\n    after second on=success\n", "  sequence box id=q1 {\n    after second on=success\n    var total value=1\n")), With(("table \"dbo.Shops\"", "table value=\"total + 1\"")), "#s4|table", "would mean the var total of box");
        Asks("a variable renamed and used", With(("var low type", "var least type"), ("from-low from=low", "from-low from=least")), With(("table \"dbo.Shops\"", "table from=low")), "#s4|table", "In the merged file, low would mean nothing in this file");
        Asks("the item of a loop, for a step that leaves the loop", With(("    after box on=success\n    step visit tool=http.call id=s5 {\n      address from=shop.Address\n    }\n  } // shop\n", "    after box on=success\n  } // shop\n  step visit tool=http.call id=s5 {\n    address \"x\"\n  }\n")), With(("      address from=shop.Address\n", "      address from=shop.Address\n      header x from=shop.Name\n")), "#s5|header = Text x", "They mean the current item of shop (l1) by shop.Name");
        Asks("batch-size and batchSize", With(("  step first tool", "  step fileCount tool=x id=s9\n  step first tool")), With(("  step last tool", "  step file-count tool=x id=s8\n  step last tool")), "spelling graph file-count and fileCount", "In C# they are the same name");
        Asks("a new step takes the name of a parameter in C#", With(("  step first tool", "  step batchSize tool=x id=s9\n  step first tool")), With(("table \"dbo.Shops\"", "table value=\"batchSize + 1\"")), "#s4|table", "Table of step later");
        Asks("one name from two sides", With(("  step first tool", "  step count tool=x id=s9\n  step first tool")), With(("  step last tool", "  step count tool=x id=s8\n  step last tool")), "problem same name g1 count 2", "The name count is there twice");
        File("a wire with the longer path, and its container unwrapped",
            With(("  sequence box id=q1 {\n    after second on=success\n    step inner tool=sql.run id=s3 {\n      connection warehouse\n      query #\"\"\"\n        SELECT \"a\"\n          FROM b\n        \"\"\"#\n    }\n    step later tool=sql.run id=s4 {\n      after inner on=success\n      table \"dbo.Shops\"\n      path value=\"inner.Rows + low\"\n    }\n  } // box\n",
                "  step inner tool=sql.run id=s3 {\n    after second on=success\n    connection warehouse\n    query #\"\"\"\n      SELECT \"a\"\n        FROM b\n      \"\"\"#\n  }\n  step later tool=sql.run id=s4 {\n    after inner on=success\n    table \"dbo.Shops\"\n    path value=\"inner.Rows + low\"\n  }\n"), ("after box on", "after later on")),
            With(("after inner on=success", "after box.inner on=any")),
            With(("  sequence box id=q1 {\n    after second on=success\n    step inner tool=sql.run id=s3 {\n      connection warehouse\n      query #\"\"\"\n        SELECT \"a\"\n          FROM b\n        \"\"\"#\n    }\n    step later tool=sql.run id=s4 {\n      after inner on=success\n      table \"dbo.Shops\"\n      path value=\"inner.Rows + low\"\n    }\n  } // box\n",
                "  step inner tool=sql.run id=s3 {\n    after second on=success\n    connection warehouse\n    query #\"\"\"\n      SELECT \"a\"\n        FROM b\n      \"\"\"#\n  }\n  step later tool=sql.run id=s4 {\n    after inner on=any\n    table \"dbo.Shops\"\n    path value=\"inner.Rows + low\"\n  }\n"), ("after box on", "after later on")));

        // --- A graph that fits together on each side only ---

        // Steps and containers on one line each, and what the two sides make of them.
        static string Graph(params string[] lines) => "graph g id=g1 {\n" + string.Concat(lines.Select(line => $"  {line}\n")) + "}\n";
        string[] a = ["step a tool=t id=a1 {", "}"], b = ["step b tool=t id=b1 {", "}"], box = ["sequence p id=p1 {", "} // p"], other = ["sequence q id=q1 {", "} // q"];

        Asks("two wires make a circle", Graph([a[0], "  after b on=success", .. a[1..], .. b]), Graph([.. a, b[0], "  after a on=success", .. b[1..]]), "problem circle g1 #a1, #b1".Replace("#", ""), "make a circle", Graph([.. a, .. b]));
        Asks("two containers moved into each other", Graph(box[0], "  sequence q id=q1 {", "  } // q", box[1]), Graph(other[0], "  sequence p id=p1 {", "  } // p", other[1]), "#p1 home, #q1 home", "put each container into the other", Graph([.. box, .. other]));
        Asks("a step moved to two places", Graph([box[0], "  step a tool=t id=a1 {", "  }", box[1], .. other]), Graph([.. box, other[0], "  step a tool=t id=a1 {", "  }", other[1]]), "#a1 home", "The place of step a. You put it into sequence p. They put it into sequence q", Graph([.. a, .. box, .. other]));
        Asks("a step added to a container that the other side deleted", Graph(a), Graph([.. a, box[0], "  step n tool=t id=n1 {", "    connection x", "  }", box[1]]), "#p1 deleted", "Sequence p. You deleted it. They added step n.", Graph([.. a, .. box]));
        Asks("a step added to a container that the other side took away around its steps", Graph(a), Graph(box[0], "  step a tool=t id=a1 {", "  }", "  step n tool=t id=n1", box[1]), "#p1 deleted", "They added step n", Graph(box[0], "  step a tool=t id=a1 {", "  }", box[1]));
        Asks("a step deleted while its note changes", Graph(b), Graph(["// new", .. a, .. b]), "#a1 deleted", "They changed the note of step a", Graph(["// old", .. a, .. b]));
        Asks("a step deleted and used by the other side", Graph(b), Graph([.. a, b[0], "  bind v from=a.x", b[1]]), "#b1|bind bind v".Replace(" bind v", " = Text v"), "They mean the step a (a1) by a.x. In the merged file, a.x would mean nothing", Graph([.. a, .. b]));
        Asks("a step deleted while another one begins to wait for it", Graph(b), Graph([.. a, b[0], "  after a on=success", b[1]]), "#b1|after = Text #a1|", "In the merged file, a would mean nothing in this file", Graph([.. a, .. b]));
        File("a step deleted by both, and a step deleted that nobody else touched", Graph(b), Graph([.. b, "step c tool=t id=c1"]), Graph([.. b, "step c tool=t id=c1"]), Graph([.. a, .. b]));
        Asks("the same step added twice, and not alike", Graph([.. a, "step n tool=t id=n1 {", "  x 1", "}"]), Graph([.. a, "step n tool=t id=n1 {", "  y 1", "}"]), "#n1", "Step n", Graph(a));
        File("the same step added twice and alike", Graph([.. a, "step n tool=t id=n1 {", "  x 1", "}"]), Graph([.. a, "step n tool=t id=n1 {", "  x 1", "}"]), Graph([.. a, "step n tool=t id=n1 {", "  x 1", "}"]), Graph(a));
        Asks("a step renamed to two names", Graph("step x tool=t id=a1 {", "}"), Graph("step y tool=t id=a1 {", "}"), "#a1 name", "The name of step a. You changed it from a to x. They changed it from a to y", Graph(a));
        File("the name and a property on one line", Graph("step x tool=t id=a1 {", "}"), Graph("step a tool=t title=n id=a1 {", "}"), Graph("step x tool=t title=n id=a1 {", "}"), Graph(a));
        Asks("another tool, and a setting of the old one", Graph("step a tool=u id=a1 {", "  x 1", "}"), Graph("step a tool=t id=a1 {", "  x 2", "}"), "#a1 kind", "What step a runs. You changed what it runs to step a tool=u id=a1. They changed x", Graph("step a tool=t id=a1 {", "  x 1", "}"));
        Asks("a table for the query, and a procedure for the same query", Graph("step a tool=t id=a1 {", "  table x", "}"), Graph("step a tool=t id=a1 {", "  procedure y", "}"), "#a1 instead of query", "You put table x in the place of query. They put procedure y in the place of query", Graph("step a tool=t id=a1 {", "  query z", "}"));
        Asks("a wire taken away, and a value that needs it", Graph([.. a, .. b]), Graph([.. a, b[0], "  after a on=success", "  bind v from=a.x", b[1]]), "waits #b1|bind = Text v #a1|.x", "b does not wait for that step any more", Graph([.. a, b[0], "  after a on=success", b[1]]));
        Asks("a wire for the failure now, and a value that needs the success", Graph([.. a, b[0], "  after a on=failure", b[1]]), Graph([.. a, b[0], "  after a on=success", "  bind v from=a.x", b[1]]), "waits #b1|bind = Text v #a1|.x", "b does not wait for the success of that step any more", Graph([.. a, b[0], "  after a on=success", b[1]]));
        Asks("another format, and a column of the old one", Graph("step a id=a1 {", "  format json {", "    quote x", "  }", "}"), Graph("step a id=a1 {", "  format csv {", "    quote y", "  }", "}"), "#a1|format inside", "You changed it to format json. They changed quote in it", Graph("step a id=a1 {", "  format csv {", "    quote x", "  }", "}"));
        File("two columns of one format", Graph("step a id=a1 {", "  format csv {", "    column x type=int", "    column y", "  }", "}"), Graph("step a id=a1 {", "  format csv {", "    column x", "    column y type=int", "  }", "}"), Graph("step a id=a1 {", "  format csv {", "    column x type=int", "    column y type=int", "  }", "}"), Graph("step a id=a1 {", "  format csv {", "    column x", "    column y", "  }", "}"));
        Asks("a comment inside a line that the other side changed", Graph("step a id=a1 {", "  x /* why */ 1", "}"), Graph("step a id=a1 {", "  x 2", "}"), "comment /* why */", "The merged file would not have it any more", Graph("step a id=a1 {", "  x 1", "}"));
        Asks("two steps that swap their names, and a wire from one of them", Graph("step b id=a1", "step a id=b1", "step c id=c1 {", "  after b on=success", "}"), Graph("step a id=a1", "step b id=b1", "step c id=c1 {", "  after a on=success", "  bind v value=\"a.x\"", "}"), "#c1|bind = Text v", "In the merged file, the C# a.x would mean the step a (b1)", Graph("step a id=a1", "step b id=b1", "step c id=c1 {", "  after a on=success", "}"));
        string[] chain = [.. a, b[0], "  after a on=success", b[1]], between = [.. a, "step n tool=t id=n1 {", "  after a on=success", "}", b[0], "  after n on=success", b[1]];
        string Wrapped(string line, params string[] first) => Graph([line, .. first.Concat(chain).Select(inner => "  " + inner), "} // w"]);
        Asks("wrapped in a transaction while a step is added between", Wrapped("sequence w id=w1 {", "one-transaction warehouse"), Graph(between), "#n1|after = Text #a1|, problem no neighbours b1 n1", "They mean the step a (a1) by a. In the merged file, a would mean nothing in this file", Graph(chain));
        Asks("wrapped in a loop while a step is added between", Wrapped("for-each w in=list id=w1 {"), Graph(between), "#n1|after = Text #a1|, problem no neighbours b1 n1", "They mean the step a (a1) by a. In the merged file, a would mean nothing in this file", Graph(chain));
        File("wrapped while two steps are added between", Wrapped("sequence w id=w1 {"), Graph([.. between[..5], "step m tool=t id=m1 {", "  after n on=success", "}", b[0], "  after m on=success", b[1]]),
            Graph(["sequence w id=w1 {", .. new[] { a[0], a[1], between[2], between[3], between[4], "step m tool=t id=m1 {", "  after n on=success", "}", b[0], "  after m on=success", b[1] }.Select(line => "  " + line), "} // w"]), Graph(chain));
        Asks("wrapped while a step is added behind", Wrapped("sequence w id=w1 {"), Graph([.. chain, "step n tool=t id=n1 {", "  after b on=success", "}"]), "#n1|after = Text #b1|", "After b of step n", Graph(chain));
        Asks("cases in another order", Graph("switch \"x\" id=w1 {", "  case \"2\" {", "  }", "  case \"1\" {", "  }", "  case \"3\" {", "  }", "} // switch"), Graph("switch \"x\" id=w1 {", "  case \"1\" {", "  }", "  case \"3\" {", "  }", "  case \"2\" {", "  }", "} // switch"), "order #w1 case", "The order of", Graph("switch \"x\" id=w1 {", "  case \"1\" {", "  }", "  case \"2\" {", "  }", "  case \"3\" {", "  }", "} // switch"));

        File("a case added in front of the one that the other side works in",
            Graph("switch \"x\" id=w1 {", "  case \"0\" {", "  }", "  case \"1\" {", "    var low value=1", "    step a id=a1 {", "    }", "  }", "} // switch"),
            Graph("switch \"x\" id=w1 {", "  case \"1\" {", "    var low value=1", "    step a id=a1 {", "      bind v from=low", "    }", "  }", "} // switch"),
            Graph("switch \"x\" id=w1 {", "  case \"0\" {", "  }", "  case \"1\" {", "    var low value=1", "    step a id=a1 {", "      bind v from=low", "    }", "  }", "} // switch"),
            Graph("switch \"x\" id=w1 {", "  case \"1\" {", "    var low value=1", "    step a id=a1 {", "    }", "  }", "} // switch"));

        Asks("wrapped in a sequence with a setting in its line while a step is added between", Wrapped("sequence w one-transaction=#true id=w1 {"), Graph(between), "#n1|after = Text #a1|, problem no neighbours b1 n1", "does not join two neighbours", Graph(chain));
        File("two settings with one name, and one that is called like the second of them", Graph("step a id=a1 {", "  bind v 1", "  bind v 2", "  bind \"v (2)\" 3", "}"), Graph("step a id=a1 {", "  bind v 1", "  bind v 2", "  bind \"v (2)\" 4", "}"), Graph("step a id=a1 {", "  bind v 1", "  bind v 2", "  bind \"v (2)\" 4", "}"), Graph("step a id=a1 {", "  bind v 1", "  bind v 2", "  bind \"v (2)\" 3", "}"));
        string[] hidden = ["sequence s id=s1 {", "  var x value=1", "  step a id=a1", "}"], reads = ["step b id=b1 {", "  after s on=success", "  bind v from=s.x.y", "}"];
        Asks("a step that gets the name of a variable beside it, and a value from outside", Graph([.. hidden, .. reads]), Graph(hidden[0], hidden[1], "  step x id=a1", hidden[3]), "#b1|bind = Text v", "Bind v of step b", Graph(hidden));
        string[] plain = ["sequence s id=s1 {", "  step a id=a1", "} // s"], more = [plain[0], plain[1], "  step b id=b1", plain[2]];
        Asks("a container that becomes a loop, and a step added to it", Graph("for-each s in=\"rows\" id=s1 {", plain[1], plain[2]), Graph(more), "#s1 runs", "You changed how it runs: for-each s in=\"rows\" id=s1. They put step b into it", Graph(plain));
        Asks("a container that becomes a transaction, and a step added to it", Graph(plain[0], "  one-transaction warehouse", plain[1], plain[2]), Graph(more), "#s1 runs", "one-transaction warehouse. They put step b into it", Graph(plain));
        File("a container that gets another name, and a step added to it", Graph("sequence t id=s1 {", plain[1], "} // t"), Graph(more), Graph("sequence t id=s1 {", plain[1], "  step b id=b1", "} // t"), Graph(plain));
        File("both make the same loop, and one adds a step to it", Graph("for-each s in=\"rows\" id=s1 {", plain[1], plain[2]), Graph("for-each s in=\"rows\" id=s1 {", plain[1], "  step b id=b1", plain[2]), Graph("for-each s in=\"rows\" id=s1 {", plain[1], "  step b id=b1", plain[2]), Graph(plain));
        File("the same line once more, and a comment behind the first",
            Graph("var low value=1", "var other value=1", "var low value=1"), Graph("var low value=1 // why"),
            Graph("var low value=1 // why", "var other value=1", "var low value=1"), Graph("var low value=1"));

        // --- Lines ---

        File("one side has CRLF now", Text.Replace("\n", "\r\n"), With(("SELECT 1", "SELECT 2")), With(("SELECT 1", "SELECT 2")).Replace("\n", "\r\n"));
        File("one side has a byte order mark now", "\uFEFF" + Text, With(("SELECT 1", "SELECT 2")), "\uFEFF" + With(("SELECT 1", "SELECT 2")));
        File("no line end at the end", With(("SELECT 1", "SELECT 2"))[..^1], With(("dbo.Shops", "dbo.Shop"))[..^1], With(("SELECT 1", "SELECT 2"), ("dbo.Shops", "dbo.Shop"))[..^1], Text[..^1]);
        File("a loose comment does not become the note of a new step", Graph([.. a, "", "// loose"]), Graph([.. a, "step n tool=t id=n1"]), Graph([.. a, "step n tool=t id=n1", "", "// loose"]), Graph(a));
        File("a setting for a step without braces, from both sides", Graph("step a id=a1 {", "  x 1", "}"), Graph("step a id=a1 {", "  y 1", "}"), Graph("step a id=a1 {", "  x 1", "  y 1", "}"), Graph("step a id=a1"));
        File("a step in a container with { } on one line", Graph("sequence p id=p1 {", "  step n id=n1", "} // p"), Graph("// note", "sequence p id=p1 { }"), Graph("// note", "sequence p id=p1 {", "  step n id=n1", "} // p"), Graph("sequence p id=p1 { }"));
        File("comments behind a line, a brace and a closing brace", Graph("sequence p id=p1 { // one", "  x 1", "} // p"), Graph("sequence p id=p1 {", "  x 1 // two", "} // the end"), Graph("sequence p id=p1 { // one", "  x 1 // two", "} // the end"), Graph("sequence p id=p1 {", "  x 1", "} // p"));
        File("a container renamed, and the closing line follows", Graph("sequence r id=p1 {", "  x 1", "} // r"), Graph("sequence p id=p1 {", "  x 2", "} // p"), Graph("sequence r id=p1 {", "  x 2", "} // r"), Graph("sequence p id=p1 {", "  x 1", "} // p"));
        File("what /- switches off", Graph([.. a, "/- step b tool=t id=b1 {", "  after a on=success", "}"]), Graph("step a tool=u id=a1 {", "}"), Graph("step a tool=u id=a1 {", "}", "/- step b tool=t id=b1 {", "  after a on=success", "}"), Graph(a));

        // --- Files that cannot be merged yet ---

        Asks("text that cannot be read", With(("SELECT 1\"", "SELECT 1")), Text, "unread", "You have this in the file: Line 8");
        Asks("a step without an id", Text, With(("tool=sql.query id=s1", "tool=sql.query")), "unread", "step first has no id");
        Asks("one id for two steps", Text, With(("id=s2", "id=s1")), "unread", "The id s1 is there 2 times");
        Asks("two statements on one line", With(("    connection warehouse\n    query \"SELECT 1\"\n", "    connection warehouse; query \"SELECT 1\"\n")), Text, "unread", "shares its line");
        Asks("a block that is switched off", With(("  step last tool=mail.send id=s6 {", "  step last tool=mail.send id=s6 /- { x 1; } {")), Text, "unread", "switched off");
    }
}
