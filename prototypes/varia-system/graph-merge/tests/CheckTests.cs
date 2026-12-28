using Varia.Proofs.GraphFiles;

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
            With(("after inner on=success", "after box.inner on=success tag=x")),
            With(("  sequence box id=q1 {\n    after second on=success\n    step inner tool=sql.run id=s3 {\n      connection warehouse\n      query #\"\"\"\n        SELECT \"a\"\n          FROM b\n        \"\"\"#\n    }\n    step later tool=sql.run id=s4 {\n      after inner on=success\n      table \"dbo.Shops\"\n      path value=\"inner.Rows + low\"\n    }\n  } // box\n",
                "  step inner tool=sql.run id=s3 {\n    after second on=success\n    connection warehouse\n    query #\"\"\"\n      SELECT \"a\"\n        FROM b\n      \"\"\"#\n  }\n  step later tool=sql.run id=s4 {\n    after inner on=success tag=x\n    table \"dbo.Shops\"\n    path value=\"inner.Rows + low\"\n  }\n"), ("after box on", "after later on")));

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
        Asks("the same step added twice, and not alike", Graph([.. a, "step n tool=t id=n1 {", "  x 1", "}"]), Graph([.. a, "step n tool=t id=n1 {", "  y 1", "}"]), "#n1", "Step n. You added step n tool=t id=n1 with x 1. They added step n tool=t id=n1 with y 1", Graph(a));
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
        string[] pair = ["step c id=c1 {", "  after a on=success", "  // why", "  after b on=success", "}"];
        string Two(string first, string second) => Graph(["step b id=o1", "sequence p id=p1 {", $"  step {first} id=a1", $"  step {second} id=b1", .. pair.Select(line => "  " + line), "}"]);
        Asks("two steps renamed by hand, so that one wire takes the place of another one", Two("x", "b"), Two("a", "a"), "#c1|after = Text #a1|, #c1|after = Text #b1|", "After b of step c. You mean the step b (b1) by b. They mean the step b (o1) by b. In the merged file, a would mean the step a (b1)", Two("a", "b"));
        string[] chain = [.. a, b[0], "  after a on=success", b[1]], between = [.. a, "step n tool=t id=n1 {", "  after a on=success", "}", b[0], "  after n on=success", b[1]];
        string Wrapped(string line, params string[] first) => Graph([line, .. first.Concat(chain).Select(inner => "  " + inner), "} // w"]);
        Asks("wrapped in a transaction while a step is added between", Wrapped("sequence w id=w1 {", "one-transaction warehouse"), Graph(between), "#n1|after = Text #a1|, problem no neighbours b1 n1", "They mean the step a (a1) by a. In the merged file, a would mean nothing in this file", Graph(chain));
        Asks("wrapped in a loop while a step is added between", Wrapped("for-each w in=list id=w1 {"), Graph(between), "#n1|after = Text #a1|, problem no neighbours b1 n1", "They mean the step a (a1) by a. In the merged file, a would mean nothing in this file", Graph(chain));
        File("wrapped while two steps are added between", Wrapped("sequence w id=w1 {"), Graph([.. between[..5], "step m tool=t id=m1 {", "  after n on=success", "}", b[0], "  after m on=success", b[1]]),
            Graph(["sequence w id=w1 {", .. new[] { a[0], a[1], between[2], between[3], between[4], "step m tool=t id=m1 {", "  after n on=success", "}", b[0], "  after m on=success", b[1] }.Select(line => "  " + line), "} // w"]), Graph(chain));
        Asks("wrapped while a step is added behind", Wrapped("sequence w id=w1 {"), Graph([.. chain, "step n tool=t id=n1 {", "  after b on=success", "}"]), "#n1|after = Text #b1|", "After b of step n", Graph(chain));
        Asks("wrapped in a sequence with a catch while a step is added between", Graph(["sequence w id=w1 {", .. chain.Select(line => "  " + line), "  catch {", "  }", "} // w"]), Graph(between), "#n1|after = Text #a1|, problem no neighbours b1 n1", "does not join two neighbours", Graph(chain));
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

        string[] onTwo = ["step c id=c1 {", "  after a on=success", "  after b on=failure", "}"];
        Asks("a wire taken away and its condition changed, beside two wires from one step", Graph([.. a, .. b, onTwo[0], "  after a on=any", onTwo[2], onTwo[3]]), Graph([.. a, .. b, onTwo[0], "  after b on=success", onTwo[2], onTwo[3]]), "#c1|after  after\n= Text #a1|\non= Text success deleted", "They removed it", Graph([.. a, .. b, .. onTwo]));
        File("the condition of a wire changed, and a second wire from the same step added", Graph([.. a, .. b, onTwo[0], onTwo[1], "  after b on=any", onTwo[3]]), Graph([.. a, .. b, .. onTwo[..3], "  after b on=success", onTwo[3]]), Graph([.. a, .. b, onTwo[0], onTwo[1], "  after b on=any", "  after b on=success", onTwo[3]]), Graph([.. a, .. b, .. onTwo]));

        string Same(string first, string second) => Graph([.. a, .. b, onTwo[0], "  after a on=" + first, "  // why", second, onTwo[3]]);
        File("two wires that both sides together make the same, and a note on the second one", Same("any", "  after a on=failure"), Same("failure", "  after b on=success"), Same("failure", "  after a on=failure"), Same("any", "  after b on=success"));

        static string Undo(string name, params string[] lines) => Graph([$"var {name} value=1", "step a id=a1 {", .. lines, "}"]);
        File("two lines change places, and the variable in one of them is renamed", Undo("low", "  undoes low.y", "  undoes x"), Undo("least", "  undoes x", "  undoes least.y"), Undo("least", "  undoes least.y", "  undoes x"), Undo("low", "  undoes x", "  undoes low.y"));

        File("the same, and both lines name that variable", Undo("low", "  undoes low.y 2", "  undoes low.y 1"), Undo("least", "  undoes least.y 1", "  undoes least.y 2"), Undo("least", "  undoes least.y 2", "  undoes least.y 1"), Undo("low", "  undoes low.y 1", "  undoes low.y 2"));

        // --- What a step waits for, also without naming a value of it ---

        string[] waits = [.. a, b[0], "  after a on=success", b[1], "step c tool=t id=c1 {", "  after a on=success", "  after b on=success", "}"], onlyB = [.. a, b[0], "  after a on=success", b[1], "step c tool=t id=c1 {", "  after b on=success", "}"];
        Asks("each side takes away another way of waiting", Graph([.. a, .. b, .. waits[5..]]), Graph(onlyB), "waits #c1 #a1", "That step c waits for step a. You let it wait for its success. They let it wait for its success. In the merged file, step c does not wait for step a any more", Graph(waits));
        Asks("one side lets a step run after a failure, and the other one relied on it", Graph([.. a, b[0], "  after a on=any", b[1], .. waits[5..]]), Graph(onlyB), "waits #c1 #a1", "In the merged file, step c does not wait for the success of step a any more", Graph(waits));
        Asks("a step added behind another one that no longer waits", Graph([.. a, .. b]), Graph([.. a, b[0], "  after a on=success", b[1], "step n tool=t id=n1 {", "  after b on=success", "}", "step m tool=t id=m1 {", "  after n on=success", "}"]), "waits #n1 #a1", "That step n waits for step a. You do not have both. They let it wait for its success", Graph([.. a, b[0], "  after a on=success", b[1]]));
        Asks("the same between two containers", Graph("sequence p id=p1 {", "  step a id=a1", "}", "sequence q id=q1 {", "  step b id=b1", "}", "sequence r id=r1 {", "  after p on=success", "  after q on=success", "  step c id=c1", "}"), Graph("sequence p id=p1 {", "  step a id=a1", "}", "sequence q id=q1 {", "  after p on=success", "  step b id=b1", "}", "sequence r id=r1 {", "  after q on=success", "  step c id=c1", "}"),
            "waits #r1 #p1", "sequence r does not wait for sequence p any more", Graph("sequence p id=p1 {", "  step a id=a1", "}", "sequence q id=q1 {", "  after p on=success", "  step b id=b1", "}", "sequence r id=r1 {", "  after p on=success", "  after q on=success", "  step c id=c1", "}"));
        File("one side takes a wire away, and the other one another wire that nothing relied on", Graph([.. a, .. b, .. waits[5..]]), Graph([.. a, b[0], "  after a on=success", b[1], "step c tool=t id=c1 {", "  after a on=success", "}"]), Graph([.. a, .. b, "step c tool=t id=c1 {", "  after a on=success", "}"]), Graph(waits));

        // One side takes a wait away, and the other side writes the same wait in another line.
        string After(params string[] wires) => Graph([.. a, "step c tool=t id=c1 {", .. wires.Select(wire => $"  after {wire}"), "}"]);
        string[] cut = ["sequence w id=w1 {", "  step c tool=t id=c1 {", "  }", "} // w"];
        const string Still = "That step c waits for step a. You do not let it wait. They let it wait for its success. In the merged file, step c still waits for the success of step a";
        Asks("a wire taken away, and the step put into a new container with it", After(), Graph([.. a, cut[0], "  after a on=success", .. cut[1..]]), "waits #c1 #a1", Still, After("a on=success"));
        Asks("a wire taken away, and the step before it put into a new container", After(), Graph("sequence w id=w1 {", "  step a tool=t id=a1 {", "  }", "} // w", "step c tool=t id=c1 {", "  after w on=success", "}"), "waits #c1 #a1", Still, After("a on=success"));
        Asks("a wire taken away, and a step put between", After(), Graph([.. a, "step n tool=t id=n1 {", "  after a on=success", "}", "step c tool=t id=c1 {", "  after n on=success", "}"]), "waits #c1 #a1", Still, After("a on=success"));
        Asks("a wire taken away, and the step moved into a container that has the same one", Graph([.. a, cut[0], "  after a on=success", cut[^1], "step c tool=t id=c1 {", "}"]), Graph([.. a, cut[0], "  after a on=success", .. cut[1..]]), "waits #c1 #a1", Still, Graph([.. a, cut[0], "  after a on=success", cut[^1], "step c tool=t id=c1 {", "  after a on=success", "}"]));
        Asks("a wire taken away, and the step that it came from deleted, so that another one takes its place", Graph([.. onlyB[..5], "step c tool=t id=c1 {", "}"]), After("a on=success"), "waits #c1 #a1", Still, Graph(onlyB));
        Asks("a wire from a container taken away, and the container taken away around its step", Graph("sequence w id=w1 {", "  step a tool=t id=a1 {", "  }", "} // w", "step c tool=t id=c1 {", "}"), After("a on=success"), "waits #c1 #a1", Still, Graph("sequence w id=w1 {", "  step a tool=t id=a1 {", "  }", "} // w", "step c tool=t id=c1 {", "  after w on=success", "}"));
        Asks("a wire for the end only taken away, and a step put between", After(), Graph([.. a, "step n tool=t id=n1 {", "  after a on=any", "}", "step c tool=t id=c1 {", "  after n on=any", "}"]), "waits #c1 #a1", "In the merged file, step c still waits for step a", After("a on=any"));
        Asks("the same, and the new step runs only after the success", After(), Graph([.. a, "step n tool=t id=n1 {", "  after a on=success", "}", "step c tool=t id=c1 {", "  after n on=success", "}"]), "waits #c1 #a1", Still, After("a on=any"));
        Asks("a step that waits for the end only now, and the other side lets it wait for the success over another one", Graph([.. a, b[0], "  after a on=any", b[1], .. onlyB[5..]]), Graph([.. a, b[0], "  after a on=success", b[1], "step n tool=t id=n1 {", "  after a on=success", "}", onlyB[5], "  after b on=success", "  after n on=success", "}"]), "waits #c1 #a1", "You let it wait for its end. They let it wait for its success. In the merged file, step c still waits for the success of step a", Graph(onlyB));
        Asks("the same with a step behind it, which is one question", Graph([.. a, "step c tool=t id=c1 {", "}", "step d id=d1 {", "  after c on=success", "}"]), Graph([.. a, cut[0], "  after a on=success", .. cut[1..], "step d id=d1 {", "  after w on=success", "}"]), "waits #c1 #a1", Still, Graph([.. a, "step c tool=t id=c1 {", "  after a on=success", "}", "step d id=d1 {", "  after c on=success", "}"]));
        File("a wire taken away, and the step put into a new container without it", After(), Graph([.. a, .. cut]), Graph([.. a, .. cut]), After("a on=success"));
        File("each side adds a wire, and nobody took one away", Graph([.. a, .. b, onlyB[5], "  after b on=success", "}"]), Graph([.. a, b[0], "  after a on=success", b[1], "step c tool=t id=c1 {", "}"]), Graph(onlyB), Graph([.. a, .. b, "step c tool=t id=c1 {", "}"]));
        // What is in the container before, also in a lane of it, is no question of its own.
        string[] deep = ["sequence p id=p1 {", "  step a id=a1", "  finally {", "    step n id=n1", "  }", "} // p"];
        Asks("the same behind a container with a lane, which is one question", Graph([.. deep, "step c id=c1"]), Graph([.. deep, "sequence w id=w1 {", "  after p on=success", "  step c id=c1", "} // w"]), "waits #c1 #p1", "In the merged file, step c still waits for the success of sequence p", Graph([.. deep, "step c id=c1 {", "  after p on=success", "}"]));

        cases.Run("the sample: each wire taken away, and the step put into a new container with it", () =>
        {
            GraphEditor Open() => new(KdlText.Encode(Sample.Nightly), () => "w1");
            var quiet = new List<string>();
            foreach (var wire in Open().Graph.Uses.Where(use => use.IsOrderWire && use.Target?.Item?.Parent == use.Owner.Parent))
            {
                string from = wire.Target!.Item!.Id!, to = wire.Owner.Id!;
                GraphEditor yours = Open(), theirs = Open();
                yours.Disconnect(from, to);
                theirs.Wrap([to], new NewItem("sequence", "past", [], []));
                var asked = Merger.Merge(Sample.Nightly, yours.Text, theirs.Text).Questions;
                if (asked.Count == 0) quiet.Add($"{from} {to}");
                else Check.That(asked.Count == 1 && asked[0].Key == $"waits #{to} #{from}", $"For {from} {to}, it asked {string.Join("\n", asked)}");
            }
            // notify waits for reports over other steps too, so without that wire it waits for the same.
            Check.That(string.Join(", ", quiet) == "q3h7s s6t4y", $"It gave a file for {string.Join(", ", quiet)}");
        });

        // --- When a step runs at all ---

        string Alarm(string log, params string[] wires) => Graph(["step load id=a1", "step log-error id=b1 {", $"  after load on={log}", "}", "step alarm id=c1 {", .. wires.Select(wire => $"  after {wire}"), "}"]);
        const string OnFailure = "load on=failure", Behind = "log-error on=success";
        foreach (var how in new[] { "any", "success" })
            Asks($"a step that ran only after a failure, over another one that runs on {how} now", Alarm("failure", Behind), Alarm(how, OnFailure, Behind), "runs #c1", "When step alarm runs. You do not let it run if nothing fails. They do not let it run if nothing fails. In the merged file, step alarm runs if nothing fails", Alarm("failure", OnFailure, Behind));
        string Either(params string[] wires) => Graph([.. a, .. b, "step c tool=t id=c1 {", .. wires.Select(wire => $"  after {wire}"), "}"]);
        Asks("each side takes away another one of two failures", Either("b on=failure"), Either("a on=failure"), "runs #c1", "In the merged file, step c runs if nothing fails", Either("a on=failure", "b on=failure"));
        File("one side takes one of two failures away", Either("b on=failure"), Either("a on=failure", "b on=failure").Replace("tool=t id=a1", "tool=u id=a1"), Either("b on=failure").Replace("tool=t id=a1", "tool=u id=a1"), Either("a on=failure", "b on=failure"));
        string Line(string first, string last) => Graph([.. a, b[0], first, b[1], "step c tool=t id=c1 {", last, "}"]);
        Asks("a step put behind another one that runs only after a failure now", Line("  after a on=failure", "  x 1"), Line("  x 1", "  after b on=success"), "runs #c1", "You let it run if nothing fails. They let it run if nothing fails. In the merged file, step c does not run if nothing fails", Line("  x 1", "  x 1"));
        string Caught(string[] lane, params string[] tail) => Graph(["sequence p id=p1 {", "  step a id=a1", .. lane, "} // p", "step b id=b1 {", "  after p on=success", "}", .. tail]);
        Asks("a catch for a failure, and a new step that would not have run after it", Caught(["  catch {", "  }"]), Caught([], "step c id=c1 {", "  after b on=success", "}"), "runs #c1", "When step c runs. You do not have this. They do not let it run if step a fails. In the merged file, step c runs if step a fails", Caught([]));
        Asks("the same with two new steps behind each other, which is one question", Caught(["  catch {", "  }"]), Caught([], "step c id=c1 {", "  after b on=success", "}", "step d id=d1 {", "  after c on=success", "}"), "runs #c1", "When step c runs", Caught([]));
        string Meets(string good, params string[] tail) => Graph(["step a id=a1", "step good id=o1 {", $"  after a on={good}", "}", "step bad id=o2 {", "  after a on=failure", "}", "step c id=c1 {", "  after good on=success", "  after bad on=success", "}", .. tail]);
        Asks("a way that was not chosen does not count where two ways meet", Meets("success"), Meets("failure", "step n id=n1 {", "  after c on=success", "}"), "runs #n1", "In the merged file, step n runs if nothing fails", Meets("failure"));
        // The other half: a step for a failure, or one that runs either way, is left out after that failure.
        string Logged(string log, params string[] wires) => Graph(["step load id=a1", "step log id=b1 {", $"  after load on={log}", "}", "step alarm id=c1 {", .. wires.Select(wire => $"  after {wire}"), "}"]);
        Asks("a step for a failure that waits for another one now, which that failure blocks", Logged("success", "load on=failure"), Logged("any", "load on=failure", "log on=success"), "runs #c1", "When step alarm runs. You let it run if step load fails. They let it run if step load fails. In the merged file, step alarm does not run if step load fails", Logged("any", "load on=failure"));
        Asks("a catch for a failure, and a new step for the same failure", Caught(["  catch {", "    step k id=k1", "  }"]), Caught([], "step c id=c1 {", "  after p on=failure", "}"), "runs #c1", "When step c runs. You do not have this. They let it run if step a fails. In the merged file, step c does not run if step a fails", Caught([]));
        Asks("the sample: a catch for a failure, and a new alarm for the same failure", Sample.With(Sample.Nightly, ("  } // prepare\n", "\n    catch {\n      step note tool=log.write id=nt1\n    }\n  } // prepare\n")), Sample.With(Sample.Nightly, ("  } // prepare\n", "  } // prepare\n\n  step alarm tool=mail.send id=al1 {\n    after prepare on=failure\n  }\n")), "runs #al1", "They let it run if sequence prepare fails. In the merged file, step alarm does not run if sequence prepare fails", Sample.Nightly);
        string Cleaned(string how, params string[] tail) => Graph(["step a id=a1", "step b id=b1 {", $"  after a on={how}", "}", .. tail]);
        string[] cleanup = ["step c id=c1 {", "  after b on=any", "}"];
        Asks("a new cleanup behind a step that a failure blocks now", Cleaned("success"), Cleaned("any", cleanup), "runs #c1", "When step c runs. You do not have this. They let it run if step a fails. In the merged file, step c does not run if step a fails", Cleaned("any"));
        // It only waits for more. After a failure, a step that is not behind it need not start.
        string[] inserted = ["step a id=a1", "step n id=n1 {", "  after a on=success", "}", "step b id=b1 {", "  after n on=success", "}"], follows = ["step c id=c1 {", "  after b on=success", "}"];
        File("a step put between two others, and a new one behind them", Graph(inserted), Cleaned("success", follows), Graph([.. inserted, .. follows]), Cleaned("success"));
        // What does not run cannot fail, so nothing is left out after that.
        string Seldom(string how, string tool, params string[] tail) => Graph(["step a id=a1", $"step b tool={tool} id=b1 {{", $"  after a on={how}", "}", .. tail]);
        string[] warns = ["step c id=c1 {", "  after b on=failure", "}"];
        File("a step that runs only after a failure now, and a new one for the failure of it", Seldom("failure", "t"), Seldom("success", "t", warns), Seldom("failure", "t", warns), Seldom("success", "t"));
        string[] joins = ["step x id=x1", "step c id=c1 {", "  after x on=success", "  after b on=success", "}"];
        File("a step that ran only after a failure, and a new one where two ways meet", Seldom("any", "t"), Seldom("failure", "t", joins), Seldom("any", "t", joins), Seldom("failure", "t"));
        File("a wire from each side, and a step that so waits for one more", Graph(["step a id=a1", "step b id=b1 {", "  after a on=success", "}", "step c id=c1"]), Graph(["step a id=a1", "step b id=b1", "step c id=c1 {", "  after b on=success", "}"]), Cleaned("success", follows), Graph("step a id=a1", "step b id=b1", "step c id=c1"));
        string Boxed(params string[] inside) => Graph(["sequence p id=p1 {", .. inside.Select(line => "  " + line), "} // p"]);
        File("a step put between two others in a container, and a new one behind them", Boxed(inserted), Boxed(["step a id=a1", "step b id=b1 {", "  after a on=success", "}", .. follows]), Boxed([.. inserted, .. follows]), Boxed("step a id=a1", "step b id=b1 {", "  after a on=success", "}"));
        string Logs(string first, string last, params string[] wires) => Graph(["step load id=a1", "step b id=b1", "step log id=d1 {", .. new[] { first, last }.Where(wire => wire.Length > 0).Select(wire => $"  after {wire}"), "}", "step alarm id=c1 {", .. wires.Select(wire => $"  after {wire}"), "}"]);
        Asks("one of two failures is enough, whichever wire comes first", Logs("", "load on=failure", "log on=success"), Logs("b on=failure", "load on=failure", "load on=failure", "log on=success"), "runs #c1", "In the merged file, step alarm runs if step b fails", Logs("", "load on=failure", "load on=failure", "log on=success"));

        string Watched(string how, params string[] more) => Graph(["sequence p id=p1 {", "  step a id=a1", .. more, "} // p", "step c id=c1 {", $"  after p on={how}", "}"]);
        File("a step that runs only after a failure now, and a new step that can fail there", Watched("failure"), Watched("any", "  step n id=n1"), Watched("failure", "  step n id=n1"), Watched("any"));
        File("a finally, and a new step", Caught(["  finally {", "  }"]), Caught([], "step c id=c1 {", "  after b on=success", "}"), Caught(["  finally {", "  }"], "step c id=c1 {", "  after b on=success", "}"), Caught([]));

        // --- Taken out of something that the other side deleted ---

        string[] full = ["step a tool=t id=a1 {", "  query \"q\"", "  returns one-row", "}"], less = [full[0], full[1], full[3]];
        Asks("a step deleted while a setting is taken out of it", Graph(b), Graph([.. less, .. b]), "#a1 deleted", "Step a. You deleted it. They removed returns of step a.", Graph([.. full, .. b]));
        Asks("a step deleted while a wire is taken from it", Text.Replace("  step last tool=mail.send id=s6 {\n    after shop on=success\n  }\n", ""), With(("  step last tool=mail.send id=s6 {\n    after shop on=success\n  }\n", "  step last tool=mail.send id=s6 {\n  }\n")), "#s6 deleted", "Step last. You deleted it. They removed after shop of step last.");
        const string Count = "    step count-old tool=sql.query id=sc9v3 {\n      after mark-started on=success\n      connection warehouse\n      query \"SELECT COUNT(*) AS Rows FROM dbo.Sales\"\n      returns one-row\n    }\n";
        Asks("the sample: a step deleted while a setting is taken out of it", Sample.With(Sample.Nightly, (Count, "")), Sample.With(Sample.Nightly, (Count, Count.Replace("      returns one-row\n", ""))), "#sc9v3 deleted", "Step count-old. You deleted it. They removed returns of step count-old.", Sample.Nightly);
        string Held(params string[] lines) => Graph(["sequence p id=p1 {", .. lines.Select(line => "  " + line), "} // p", .. b]);
        Asks("a container deleted while a setting is taken out of a step in it", Graph(b), Held(less), "#p1 deleted", "Sequence p. You deleted it. They removed returns of step a.", Held(full));
        Asks("a container taken away around its steps while a setting is taken out of it", Graph([.. full, .. b]), Held(full), "#p1 deleted", "They removed keep-going of sequence p.", Held(["keep-going #true", .. full]));
        Asks("a container deleted while a lane is taken out of it", Graph(b), Held(full), "#p1 deleted", "They removed finally of sequence p.", Held([.. full, "finally {", "}"]));
        string Columns(params string[] lines) => Graph(["step a id=a1 {", "  format csv {", .. lines.Select(line => "    column " + line), "  }", "}", .. b]);
        Asks("a step deleted while two columns in it change places", Graph(b), Columns("y", "x"), "#a1 deleted", "They changed the order of column of format of step a.", Columns("x", "y"));
        Asks("a container deleted while two cases in it change places", Graph(b), Graph(["switch \"x\" id=w1 {", "  case \"2\" {", "  }", "  case \"1\" {", "  }", "} // switch", .. b]), "#w1 deleted", "They changed the order of case of switch", Graph(["switch \"x\" id=w1 {", "  case \"1\" {", "  }", "  case \"2\" {", "  }", "} // switch", .. b]));
        string[] c = ["step c tool=t id=c1 {", "}"], both = [c[0], "  after a on=success", "  after b on=success", c[1]];
        File("a step deleted while two wires of it change places", Graph([.. a, .. b]), Graph([.. a, .. b, both[0], both[2], both[1], both[3]]), Graph([.. a, .. b]), Graph([.. a, .. b, .. both]));
        Asks("a step deleted while a column is taken out of it", Graph(b), Columns("x"), "#a1 deleted", "They removed column y of step a.", Columns("x", "y"));
        Asks("a setting removed while a column is taken out of it", Graph(["step a id=a1 {", "}", .. b]), Columns("x"), "#a1|format deleted", "Format of step a. You removed it. They removed column y", Columns("x", "y"));
        File("a container deleted, and a step in it deleted by the other side", Graph(b), Held(full), Graph(b), Held([.. full, "step n tool=t id=n1 {", "  x 1", "}"]));
        File("a step deleted, and by the other side the one that it waited for", Graph(a), Graph(b), Graph(), Graph([.. a, b[0], "  after a on=success", b[1]]));

        // --- What a step stands in ---

        string[] outer = ["for-each w in=\"rows\" id=w1 {", .. plain.Select(line => "  " + line), "} // w"];
        Asks("a container put into a new loop, and a step added to it", Graph(outer), Graph(more), "#s1 around", "What is around sequence s. You put it into for-each w in=\"rows\" id=w1. They put step b into it", Graph(plain));
        Asks("a container taken out of a loop, and a step added to it", Graph([.. plain, outer[0], outer[^1]]), Graph([outer[0], .. more.Select(line => "  " + line), outer[^1]]), "#s1 around", "You took it out of for-each w in=\"rows\" id=w1. They put step b into it", Graph(outer));
        Asks("a container put into a new sequence that tries again, and a step added to it", Graph(["sequence w id=w1 {", "  retry 3", .. plain.Select(line => "  " + line), "} // w"]), Graph(more), "#s1 around", "You put it into sequence w id=w1", Graph(plain));
        Asks("a container put into a lane, and a step added to it", Graph(["sequence w id=w1 {", "  catch {", .. plain.Select(line => "    " + line), "  }", "} // w"]), Graph(["sequence w id=w1 {", "} // w", .. more]), "#s1 around", "You put it into catch of sequence w", Graph(["sequence w id=w1 {", "} // w", .. plain]));
        Asks("a container that tries again now, and a step added to it", Graph(plain[0], "  retry 3", plain[1], plain[2]), Graph(more), "#s1 runs", "You changed how it runs: sequence s id=s1, retry 3. They put step b into it", Graph(plain));
        string[] two = [plain[0], plain[1], "  step b id=b1", "  sequence t id=t1 {", "  }", plain[2]], inner = [plain[0], plain[1], "  sequence t id=t1 {", "    step b id=b1", "  }", plain[2]];
        File("a container put into a new loop, and a step moved inside it that it held before", Graph([outer[0], .. two.Select(line => "  " + line), outer[^1]]), Graph(inner), Graph([outer[0], .. inner.Select(line => "  " + line), outer[^1]]), Graph(two));
        Asks("a container taken out of a loop, and a step moved into it from outside", Graph([.. plain, outer[0], outer[^1], .. b]), Graph([outer[0], .. more[..2].Select(line => "  " + line), "    step b tool=t id=b1 {", "    }", "  } // s", outer[^1]]), "#s1 around", "You took it out of for-each w", Graph([.. outer, .. b]));
        File("a container put into a new sequence, and a step added to it", Graph(["sequence w id=w1 {", .. plain.Select(line => "  " + line), "} // w"]), Graph(more), Graph(["sequence w id=w1 {", .. more.Select(line => "  " + line), "} // w"]), Graph(plain));
        string[] pairOf = ["  step a id=a1", "  step b id=b1", "} // p"], apart = ["sequence p id=p1 {", pairOf[0], "} // p", "step b id=b1"];
        string Together(string first, params string[] settings) => Graph([first, .. settings, .. pairOf]);
        foreach (var setting in new[] { "one-transaction warehouse", "keep-one-connection warehouse" })
            Asks($"a container that gets {setting}, and a step taken out of it", Together(apart[0], "  " + setting), Graph(apart), "around #b1", $"What is around step b. You let it run in sequence p with {setting}. They do not let it run there. In the merged file, it would not run there", Together(apart[0]));
        Asks("the same, and the step goes into another container", Graph([apart[0], "  one-transaction warehouse", .. pairOf, .. other]), Graph([.. apart[..3], other[0], "  step b id=b1", other[1]]), "around #b1", "You let it run in sequence p with one-transaction warehouse", Graph([apart[0], .. pairOf, .. other]));
        Asks("a container that becomes a loop, and a step taken out of it", Together("for-each p in=\"list\" id=p1 {"), Graph(apart), "around #b1", "You let it run in for-each p with in=\"list\"", Together(apart[0]));
        Asks("a container put into a new loop, and a step taken out of it", Graph([outer[0], "  sequence p id=p1 {", .. pairOf.Select(line => "  " + line), outer[^1]]), Graph(apart), "around #b1", "You let it run in for-each w with in=\"rows\"", Together(apart[0]));
        Asks("a container that gets a catch, and a step taken out of it", Graph([apart[0], .. pairOf[..2], "  catch {", "  }", pairOf[2]]), Graph(apart), "around #b1", "You let it run in sequence p with a catch", Together(apart[0]));
        Asks("a container that becomes a transaction, and a container in it taken out with its step", Graph([apart[0], "  one-transaction warehouse", "  sequence q id=q1 {", "    step b id=b1", "  } // q", "} // p"]), Graph([.. box, other[0], "  step b id=b1", other[1]]), "around #q1", "What is around sequence q", Graph([apart[0], "  sequence q id=q1 {", "    step b id=b1", "  } // q", "} // p"]));
        Asks("a container of another kind, and a step taken out of it", Together("parallel p id=p1 {"), Graph(apart), "around #b1", "You let it run in parallel p. They do not let it run there", Together(apart[0]));
        File("both put a step into a container, and one of them puts that into a new loop", Graph([outer[0], "  sequence p id=p1 {", .. pairOf.Select(line => "  " + line), outer[^1]]), Together(apart[0]), Graph([outer[0], "  sequence p id=p1 {", .. pairOf.Select(line => "  " + line), outer[^1]]), Graph(apart));
        string Loop(params string[] inside) => Graph([outer[0], .. inside.Select(line => "  " + line), outer[^1]]);
        File("both put a step into a container, and one of them takes that out of its loop", Graph([apart[0], .. pairOf, outer[0], outer[^1]]), Loop([apart[0], .. pairOf]), Graph([apart[0], .. pairOf, outer[0], outer[^1]]), Loop(apart[..3]).Replace("  } // w\n", "  } // w\n  step b id=b1\n"));
        File("a loop whose C# finds nothing after a rename, and a step taken out of it", Graph("step y id=o1", "for-each p in=\"x.Rows\" id=p1 {", pairOf[0], pairOf[1], pairOf[2]), Graph("step x id=o1", "for-each p in=\"x.Rows\" id=p1 {", pairOf[0], "} // p", "step b id=b1"), Graph("step y id=o1", "for-each p in=\"x.Rows\" id=p1 {", pairOf[0], "} // p", "step b id=b1"), Graph("step x id=o1", "for-each p in=\"x.Rows\" id=p1 {", pairOf[0], pairOf[1], pairOf[2]));
        File("a container that is no transaction any more, and a step taken out of it", Together(apart[0]), Graph([apart[0], "  one-transaction warehouse", .. apart[1..]]), Graph(apart), Together(apart[0], "  one-transaction warehouse"));
        File("a loop over a step that gets another name, and a step taken out of it", Graph("step y id=o1", "for-each p from=y.Rows id=p1 {", pairOf[0], pairOf[1], pairOf[2]), Graph("step x id=o1", "for-each p from=x.Rows id=p1 {", pairOf[0], "} // p", "step b id=b1"), Graph("step y id=o1", "for-each p from=y.Rows id=p1 {", pairOf[0], "} // p", "step b id=b1"), Graph("step x id=o1", "for-each p from=x.Rows id=p1 {", pairOf[0], pairOf[1], pairOf[2]));
        string[] caught = ["  catch {", "  }"], last = ["  finally {", "  }"];
        Asks("a container that gets a catch, and a step added to it", Graph([.. plain[..2], .. caught, plain[2]]), Graph(more), "#s1 runs", "You changed how it runs: sequence s id=s1, with a catch. They put step b into it", Graph(plain));
        Asks("a container that loses its catch, and a step added to it", Graph(plain), Graph([.. more[..3], .. caught, plain[2]]), "#s1 runs", "You changed how it runs: sequence s id=s1, without a catch. They put step b into it", Graph([.. plain[..2], .. caught, plain[2]]));
        Asks("a container put into a new sequence with a catch, and a step added to it", Graph(["sequence w id=w1 {", .. plain.Select(line => "  " + line), .. caught, "} // w"]), Graph(more), "#s1 around", "You put it into sequence w id=w1", Graph(plain));
        File("a container that gets a finally, and a step added to it", Graph([.. plain[..2], .. last, plain[2]]), Graph(more), Graph([.. more[..3], .. last, plain[2]]), Graph(plain));

        Asks("a source from both sides where there was none", Graph("step a id=a1 {", "  connection x", "  query \"q\"", "}"), Graph("step a id=a1 {", "  connection x", "  table \"t\"", "}"), "#a1 source", "What step a reads. You gave it query \"q\". They gave it table \"t\"", Graph("step a id=a1 {", "  connection x", "}"));

        Asks("the same new line on both sides, in a step that only one of them renamed", Graph("var low value=2", "step x id=a1 {", "  bind v value=\"low\" // y", "}"), Graph("var low value=1", "step a id=a1 {", "  bind v value=\"low\" // t", "}"), "#a1|bind = Text v", "You added bind v value=\"low\" // y. They added bind v value=\"low\" // t", Graph("var low value=1", "step a id=a1 {", "}"));

        // --- Where a value comes from ---

        string[] line = [.. a, b[0], "  after a on=success", b[1], "step c tool=t id=c1 {", "  after b on=success", "}"], reader = [.. line[..^1], "  bind v from=a.x", "}"];
        string[] Around(string first, params string[] tail) => [first, .. line[..5].Select(one => "  " + one), "} // l", line[5], "  after l on=success", .. tail, "}"];
        Asks("a step put into a new loop, and a value of it read from outside", Graph(Around("for-each l in=\"list\" id=l1 {")), Graph(reader), "source #c1|bind = Text v #a1|.x", "What l.a.x gives to bind of c. You do not have this there. They let it give one value. In the merged file, it would give a value for each item of for-each l", Graph(line));
        File("the same with a plain sequence", Graph(Around("sequence l id=l1 {")), Graph(reader), Graph(Around("sequence l id=l1 {", "  bind v from=l.a.x")), Graph(line));
        File("a step put into a new loop by the one who reads it", Graph(Around("for-each l in=\"list\" id=l1 {", "  bind v from=l.a.x")), Graph([.. line, "step d id=d1"]), Graph([.. Around("for-each l in=\"list\" id=l1 {", "  bind v from=l.a.x"), "step d id=d1"]), Graph(line));
        Asks("a container that becomes a loop, and a value read out of it", Graph(Around("for-each l in=\"list\" id=l1 {")), Graph(Around("sequence l id=l1 {", "  bind v from=l.a.x")), "source #c1|bind = Text v #a1|.x", "it would give a value for each item of for-each l", Graph(Around("sequence l id=l1 {")));
        Asks("a container that becomes a loop, and a result of it read", Graph(Around("for-each l in=\"list\" id=l1 {")), Graph(Around("sequence l id=l1 {", "  bind v from=l.Status")), "source #c1|bind = Text v #l1|.Status", "it would give a value for each item of for-each l", Graph(Around("sequence l id=l1 {")));
        Asks("a loop that becomes a sequence, and C# that reads out of it", Graph(Around("sequence l id=l1 {")), Graph(Around("for-each l in=\"list\" id=l1 {", "  bind v value=\"l.a.x.Count\"")), "source #c1|bind = Text v #a1|.x.Count", "it would give one value", Graph(Around("for-each l in=\"list\" id=l1 {")));
        Asks("the sample: a container that becomes a loop, and a count read out of it", Sample.With(Sample.Nightly, ("  sequence prepare id=q1p7r {", "  for-each prepare in=shops id=q1p7r {")), Sample.With(Sample.Nightly, ("  step free-space tool=host.facts id=sf6d2 {\n    connection warehouse-host // the machine, not the database\n  }\n", "  step free-space tool=host.facts id=sf6d2 {\n    connection warehouse-host // the machine, not the database\n  }\n  step count tool=mail.send id=sx1 {\n    after prepare on=success\n    subject from=prepare.count-old.Rows\n  }\n")),
            "source #sx1|subject #sc9v3|.Rows", "it would give a value for each item of for-each prepare", Sample.Nightly);

        // The variable hides the container of the same name from the reader of S0-05.
        string Hidden(string kind, params string[] tail) => Graph(["sequence p id=p1 {", "  var q value=1", $"  {kind} id=q1 {{", "    step a id=a1", "  } // q", "} // p", "step c id=c1 {", "  after p on=success", .. tail, "}"]);
        foreach (var (how, value) in new[] { ("a value", "  bind v from=p.q.a.x"), ("C#", "  bind v value=\"p.q.a.x\"") })
            Asks($"a container that becomes a loop, and {how} read out of it beside a variable with its name", Hidden("for-each q in=\"list\""), Hidden("sequence q", value), $"source #c1|bind = Text v #p1|.q.a.x or #a1 1", "it would give a value for each item of for-each q", Hidden("sequence q"));

        // Three steps behind each other. The first two can fill n, and the last one can read it.
        static string Fill(string first, string second, string last, string firstWire = "", string lastWire = "  after b on=success") =>
            Graph([.. new[] { "var n value=0", "step a id=a1 {", firstWire, first, "}", "step b id=b1 {", firstWire.Length > 0 ? "" : "  after a on=success", second, "}", "step c id=c1 {", lastWire, last, "}" }.Where(one => one.Length > 0)]);
        const string Into = "  into n", Reads = "  bind v from=n", Key = "source #c1|bind = Text v /var n|";
        Asks("another step fills the variable now", Fill("", Into, ""), Fill(Into, "", Reads), Key, "What n gives to bind of c. You do not have this there. They let it give the value of step a. In the merged file, it would give the value of step b", Fill("", "", ""));
        Asks("nobody fills the variable any more", Fill("", "", ""), Fill(Into, "", Reads), Key, "it would give a value that no step before it fills", Fill(Into, "", ""));
        Asks("the step that fills the variable comes later now", Fill(Into, "", "", "  after c on=success", ""), Fill(Into, "", Reads), Key, "it would give a value that no step before it fills", Fill(Into, "", ""));
        Asks("the step that fills the variable can run at the same time now", Fill(Into, "", "", "", ""), Fill(Into, "", Reads), Key, "it would give the value of step a, which it does not wait for", Fill(Into, "", ""));
        Asks("the step that fills the variable can have failed now", Fill(Into, "", "", "", "  after a on=any"), Fill(Into, "", Reads, "", "  after a on=success"), Key, "They let it give the value of step a. In the merged file, it would give the value of step a, also if that failed", Fill(Into, "", "", "", "  after a on=success"));
        string Lane(string word, string reads) => word.Length == 0 ? Graph(["sequence p id=p1 {", "  step a id=a1", "  step c id=c1 {", "    after a on=success", .. new[] { reads }.Where(one => one.Length > 0), "  }", "} // p"]) : Graph(["sequence p id=p1 {", "  step a id=a1", $"  {word} {{", "    step c id=c1 {", .. new[] { reads }.Where(one => one.Length > 0).Select(one => "  " + one), "    }", "  }", "} // p"]);
        foreach (var word in new[] { "finally", "catch" })
            Asks($"a step put into the {word}, which runs after a failure too, and a value that needs the success", Lane(word, ""), Lane("", "    bind v from=a.x"), "waits #c1|bind = Text v #a1|.x", "In the merged file, c does not wait for the success of that step any more", Lane("", ""));
        Asks("a step put into the lane of another choice, and a value of a step that is not there", Lane("else", ""), Lane("", "    bind v from=a.x"), "waits #c1|bind = Text v #a1|.x", "In the merged file, c does not wait for that step any more", Lane("", ""));
        Asks("a variable read in C#", Fill("", "", ""), Fill(Into, "", "  bind v value=\"n + 1\""), Key, "What the C# n + 1 gives to bind of c", Fill(Into, "", ""));
        Asks("both write the same new value, and each lets another step fill the variable", Fill(Into, "", Reads), Fill("", Into, Reads), Key, "You let it give the value of step a. They let it give the value of step b. In the merged file, it would give the value of step b", Fill("", "", ""));
        File("one side lets another step fill the variable, and the reader was there before", Fill(Into, Into, Reads), Fill(Into, "", Reads + " // y"), Fill(Into, Into, Reads + " // y"), Fill(Into, "", Reads));
        File("a step that fills the variable before another one does", Fill(Into, Into, ""), Fill("", Into, Reads), Fill(Into, Into, Reads), Fill("", Into, ""));
        File("a step that fills the variable after the reader", Fill("", "", "", "", "").Replace("  after a on=success", "  after c on=success\n    into n"), Fill("", "", Reads, "", "").Replace("  after a on=success", "  after c on=success"), Fill("", "", Reads, "", "").Replace("  after a on=success", "  after c on=success\n    into n"), Fill("", "", "", "", "").Replace("  after a on=success", "  after c on=success"));
        string Turns(string kind, params string[] inside) => Graph(["var n value=0", kind, "  step c id=c1 {", .. inside, "  }", "  step a id=a1 {", "    after c on=success", "    into n", "  }", "} // l"]);
        Asks("a new loop, in which the reader finds the value of the turn before", Turns("while \"x\" id=l1 {"), Turns("sequence l id=l1 {", "    bind v from=n"), Key, "it would give the value of step a, from an earlier turn", Turns("sequence l id=l1 {"));
        string Within(string kind, params string[] tail) => Graph(["var n value=0", kind, "  step a id=a1 {", "    into n", "  }", "}", .. tail]);
        Asks("the step that fills the variable runs only on a condition now", Within("if \"x\" id=l1 {", "step c id=c1 {", "  bind w 1", "}"), Within("sequence l id=l1 {", "step c id=c1 {", "  bind w 1", "  bind v from=n", "}"), Key, "it would give the value of step a in if, which it does not wait for", Within("sequence l id=l1 {", "step c id=c1 {", "  bind w 1", "}"));

        string Maybe(string first, string last) => Graph([.. new[] { "var n value=0", "step a id=a1 {", first, "}", "for-each l in=\"list\" id=l1 {", "  after a on=success", "  step b id=b1 {", "    into n", "  }", "} // l", "step c id=c1 {", "  after l on=success", last, "}" }.Where(one => one.Length > 0)]);
        Asks("a loop without items leaves what an earlier step put into the variable", Maybe("", ""), Maybe(Into, Reads), Key, "They let it give the value of step a and step b in for-each l. In the merged file, it would give the value of step b in for-each l", Maybe(Into, ""));
        string While(string code, params string[] inside) => Graph(["var n value=0", $"while \"{code}\" id=l1 {{", "  step a id=a1 {", .. inside, "  }", "} // while"]);
        Asks("a while looks at the variable again after each turn", While("x"), While("n > 1", "    into n"), "source #l1 /var n|", "They let it give the value of step a. In the merged file, it would give a value that no step before it fills", While("x", "    into n"));
        string Again(string reads, string into) => Graph([.. new[] { "var n value=0", "step a id=a1 {", "  into n", "}", "while \"x\" id=l1 {", "  after a on=success", "  step c id=c1 {", reads, "  }", "  step d id=d1 {", "    after c on=success", into, "  }", "} // while" }.Where(one => one.Length > 0)]);
        Asks("in the second turn, the reader finds what a later step put there", Again("", ""), Again("    bind v from=n", "    into n"), Key, "They let it give the value of step a and step d, from an earlier turn", Again("", "    into n"));
        string Order(string wire, string last) => Fill(Into, Into, last, "", "  after a on=success\n    after b on=success").Replace("step b id=b1 {\n    after a on=success\n", "step b id=b1 {\n" + wire);
        Asks("two steps fill the variable, and nothing says any more which one is the last", Order("", ""), Order("    after a on=success\n", Reads), Key, "it would give the value of step a and step b", Order("    after a on=success\n", ""));

        string Unsure(string wire, string last) => Graph([.. new[] { "var n value=0", "step a id=a1 {", "  into n", "}", "for-each l in=\"list\" id=l1 {", wire, "  step b id=b1 {", "    into n", "  }", "} // l", "step c id=c1 {", "  after a on=success", "  after l on=success", last, "}" }.Where(one => one.Length > 0)]);
        Asks("the same two steps fill the variable, and only their order is lost", Unsure("", ""), Unsure("  after a on=success", Reads), Key, "They let it give the value of step a and step b in for-each l. In the merged file, it would give the value of step a and step b in for-each l, in any order", Unsure("  after a on=success", ""));

        // --- A value that is not there, because its step did not run or failed ---

        string Load(string fetch, string report, string into = "") => Graph([.. new[] { "var n value=0", "step load id=a1", "step fetch id=b1 {", $"  after load on={fetch}", into, "}", "step report id=c1 {", "  after load on=success", "  after fetch on=success", report, "}" }.Where(one => one.Length > 0)]);
        Asks("a new value of a step that runs only after a failure now", Load("success", "  bind v from=fetch.Count"), Load("failure", ""), "value #c1|bind = Text v #b1|.Count", "What fetch.Count gives to bind of report if nothing fails. You let it give the value of that step. They do not have this there. In the merged file, step report runs then, and that step has not succeeded, so there is no value", Load("success", ""));
        Asks("the same through a variable", Load("success", "  bind v from=n", "  into n"), Load("failure", "", "  into n"), "value #c1|bind = Text v /var n|", "You have it so that it has the value of step fetch. They do not have this there. In the merged file, step report runs then, and no step has filled it", Load("success", "", "  into n"));
        File("the same, and whoever changed the wire has the value too", Load("success", "  bind v from=fetch.Count // y"), Load("failure", "  bind v from=fetch.Count"), Load("failure", "  bind v from=fetch.Count // y"), Load("success", "  bind v from=fetch.Count"));
        string Catch(bool has, string last, string into = "") => Graph([.. new[] { "var n value=0", "sequence p id=p1 {", "  step a id=a1 {", into, "  }", has ? "  catch {\n      step m id=m1\n    }" : "", "} // p", "step c id=c1 {", "  after p on=success", last, "}" }.Where(one => one.Length > 0)]);
        Asks("a new catch, and a new value of the step that can fail in there", Catch(true, ""), Catch(false, "  bind v from=p.a.x"), "value #c1|bind = Text v #a1|.x", "What p.a.x gives to bind of c if step a fails. You do not have this there. They do not let step c run then. In the merged file, step c runs then, and that step has not succeeded", Catch(false, ""));
        Asks("the same in C#", Catch(true, ""), Catch(false, "  bind v value=\"p.a.x + 1\""), "value #c1|bind = Text v #a1|.x", "What the C# p.a.x + 1 gives to bind of c if step a fails", Catch(false, ""));
        Asks("a new catch, and a new value of a variable that is filled in there", Catch(true, "", "    into n"), Catch(false, "  bind v from=n", "    into n"), "value #c1|bind = Text v /var n|", "They do not let step c run then. In the merged file, step c runs then, and no step has filled it", Catch(false, "", "    into n"));
        Asks("the same on the sample", Sample.With(Sample.Nightly, ("  } // prepare\n", "    catch {\n      step tell tool=mail.send id=s1new\n    }\n  } // prepare\n")), Sample.With(Sample.Nightly, ("      after weekly-sales on=success\n      connection landing\n", "      after weekly-sales on=success\n      bind before from=prepare.count-old.Rows\n      connection landing\n")), "value #s7h3x|bind = Text before #sc9v3|.Rows", "In the merged file, step build-sheet runs then, and that step has not succeeded", Sample.Nightly);
        Asks("both write the same new value, and one of them lets the step run only after a failure", Load("success", "  bind v from=fetch.Count"), Load("failure", "  bind v from=fetch.Count"), "value #c1|bind = Text v #b1|.Count", "You let it give the value of that step. They have it so that that step has not succeeded", Load("success", ""));
        // e-f and eF are one name in C#. The first of them did not run in either version, and now the other one may not either.
        string Both(string how, string last) => Graph([.. new[] { "step z id=z1", "step y id=y1 {", "  after z on=failure", "}", "step e-f id=a1 {", $"  after z on={how}", "}", "step eF id=b1 {", "  after y on=success", "}", "step c id=c1 {", "  after z on=success", "  after e-f on=success", "  after eF on=success", last, "}" }.Where(one => one.Length > 0)]);
        Asks("a new value in C# whose name is that of two steps", Both("failure", ""), Both("success", "  bind v value=\"eF.x\""), "value #c1|bind = Text v #a1|.x or #a1 1 or #b1 1", "What the C# eF.x gives to bind of c if nothing fails", Both("success", ""));
        string First(bool has, string last) => Graph([.. new[] { "var n value=0", "step z id=z1 {", "  into n", "}", "sequence p id=p1 {", "  after z on=success", "  step a id=a1", has ? "  catch {\n      step m id=m1\n    }" : "", "} // p", "step c id=c1 {", "  after p on=success", last, "}" }.Where(one => one.Length > 0)]);
        File("a new catch, and a new value of a variable that was filled before that container", First(true, ""), First(false, "  bind v from=n"), First(true, "  bind v from=n"), First(false, ""));
        string Early(bool has, string value) => Graph([.. new[] { "dataflow d id=d1 {", "  after p on=success", "  step w id=w1 {", "    in rows from=f.k", value, "  }", "} // d", "sequence p id=p1 {", "  step a id=a1", has ? "  catch {\n      step m id=m1\n    }" : "", "} // p", "step g id=g2", "dataflow f id=f1 {", "  after g on=success", "  stage k id=k1", "} // f" }.Where(one => one.Length > 0)]);
        Asks("the reader stands before the Stage in the file", Early(true, ""), Early(false, "    bind v from=p.a.x"), "value #w1|bind = Text v #a1|.x", "What p.a.x gives to bind of w if step a fails", Early(false, ""));
        string Last(string how, string last) => Graph([.. new[] { "var n value=0", "step a id=a1 {", "  into n", "}", "step b id=b1 {", $"  after a on={how}", "  into n", "}", "step c id=c1 {", "  after a on=any", "  after b on=any", last, "}" }.Where(one => one.Length > 0)]);
        Asks("another step is the last one to fill the variable, only because it runs now", Last("failure", "  bind v from=n"), Last("success", ""), "value #c1|bind = Text v /var n|", "You have it so that it has the value of step a. They do not have this there. In the merged file, step c runs then, and it has the value of step b", Last("failure", ""));
        string Outer(string open, string close, params string[] behind) => Graph(["sequence o id=o1 {", $"  {open}", "    step a id=a1", $"  }} // {close}", "} // o", .. behind]);
        Asks("a container that becomes an if, and a new step that waits for what is in it", Outer("if \"x\" id=w1 {", "if"), Outer("sequence w id=w1 {", "w", "step c id=c1 {", "  after o on=success", "}"), "waits #c1 #a1", "That step c waits for step a. You do not have both. They let it wait for its success. In the merged file, step c also runs if step a is left out", Outer("sequence w id=w1 {", "w"));

        string[] inIf = ["  if \"x\" id=w1 {", "    step b id=b1"];
        File("a step moved into an if in the container that waited for it", Graph(["sequence o id=o1 {", .. inIf, "    step a id=a1", "  }", "}"]), Graph(["step a id=a1", "sequence o id=o1 {", "  after a on=success", .. inIf, "  }", "}"]), Graph(["sequence o id=o1 {", .. inIf, "    step a id=a1", "  }", "}"]), Graph(["step a id=a1", "sequence o id=o1 {", "  after a on=success", .. inIf, "  }", "}"]));

        // --- Waiting for a Stage ---

        static string Rows(string first, string load, string drop = "", string before = "") => Graph([.. new[] { "step clear id=a1 {", before, "}", "dataflow extract id=e1 {", first, "  step r id=r1", "  stage keep id=k1 {", "    in rows from=r.rows", "  }", "} // extract", "dataflow other id=f1 {", "  stage keep id=k2", "} // other", "dataflow load id=l1 {", "  step w id=w1 {", $"    in rows from={load}.keep", "  }", "} // load", "step drop id=d1 {", "  after load on=success", drop, "}" }.Where(one => one.Length > 0)]);
        Asks("a circle over a Stage", Rows("  after clear on=success", "extract"), Rows("", "extract", "", "  after load on=success"), "circle a1, e1, l1", "Step clear, dataflow extract, dataflow load would wait for each other, so none of them could begin", Rows("", "extract"));
        Asks("a wire taken away because a Stage does the same, and another Stage read", Rows("", "extract"), Rows("", "other", "  after extract on=success"), "waits #d1 #e1", "That step drop waits for dataflow extract. You let it wait for its success. They let it wait for its success. In the merged file, step drop does not wait for dataflow extract any more", Rows("", "extract", "  after extract on=success"));
        string More(string how, params string[] flow) => Graph(["step a id=a1", "dataflow extract id=e1 {", $"  after a on={how}", "  stage keep id=k1", "} // extract", .. flow]);
        string[] late = ["dataflow late id=l1 {", "  step w id=w1 {", "    in rows from=extract.keep", "  }", "} // late"];
        Asks("a new Data Flow that reads a Stage, which is filled only after a failure now", More("failure"), More("success", late), "waits #l1 #a1", "That dataflow late waits for step a. You do not have both. They let it wait for its success. In the merged file, dataflow late does not wait for the success of step a any more", More("success"));
        File("the same Stage read by a new Data Flow, and something else changed", More("success").Replace("step a id", "step a tool=t id"), More("success", late), More("success", late).Replace("step a id", "step a tool=t id"), More("success"));

        string Kept(bool has, params string[] last) => Graph([.. new[] { "sequence p id=p1 {", "  dataflow extract id=e1 {", "    stage keep id=k1", "  } // extract", has ? "  catch {\n      step m id=m1\n    }" : "", "} // p" }.Where(one => one.Length > 0), .. late.Select(line => line.Replace("extract.keep", "p.extract.keep")), .. last]);
        // If extract fails, the catch takes the error, and late is not chosen because its Stage was not filled. So only a failure of p itself is new here.
        Asks("a new catch around a Stage, and a new step behind the reader of it", Kept(true), Kept(false, "step tell id=t1 {", "  after late on=any", "}"), "runs #t1", "In the merged file, step tell runs if sequence p fails", Kept(false));

        // --- Two new ones at one place, where the order counts ---

        string Cases(params string[] codes) => Graph(["switch \"n\" id=w1 {", .. codes.SelectMany(code => new[] { $"  case \"{code}\" {{", "  }" }), "} // switch"]);
        Asks("each side adds a case at the same place", Cases("n > 100", "n > 10"), Cases("n > 100", "n > 50"), "order #w1 case", "You do not have both. They do not have both", Cases("n > 100"));
        File("each side adds a case, one in front of the old one and one behind", Cases("n > 200", "n > 100"), Cases("n > 100", "n > 50"), Cases("n > 200", "n > 100", "n > 50"), Cases("n > 100"));
        string Else(string added, string step) => Graph([.. new[] { "switch \"n\" id=w1 {", "  case \"n > 100\" {", "  }", added, "  else {", step, "  }", "} // switch" }.Where(one => one.Length > 0)]);
        Asks("a new case, and a new step in the else", Else("  case \"n > 10\" {\n    }", ""), Else("", "    step a id=a1"), "#w1 runs", "What is in switch. You changed how it runs: switch \"n\" id=w1, with case \"n > 100\", case \"n > 10\". They put step a into it", Else("", ""));
        string Csv(params string[] names) => Graph(["step a id=a1 {", "  format csv {", .. names.Select(name => $"    column {name}"), "  }", "}"]);
        Asks("each side adds a column at the same place", Csv("x", "y"), Csv("x", "z"), "order #a1|format column", "The order of column y and column z", Csv("x"));
        cases.Run("each side adds a bind at the same place", () => Check.That(Merger.Merge(Graph("step a id=a1 {", "  bind x 1", "}"), Graph("step a id=a1 {", "  bind x 1", "  bind y 1", "}"), Graph("step a id=a1 {", "  bind x 1", "  bind z 1", "}")).Text != null, "It asked"));

        string Split(params string[] names) => Graph(["dataflow f id=f1 {", "  step split id=s1 {", .. names.Select(name => $"    output {name} value=\"row.x > 1\""), "  }", "} // f"]);
        Asks("each side adds an output of a Split at the same place", Split("huge", "large"), Split("abroad", "large"), "order #s1 output", "The order of output abroad and output huge in step split", Split("large"));
        File("each side adds an output of a Split, one in front of the old one and one behind", Split("huge", "large"), Split("large", "abroad"), Split("huge", "large", "abroad"), Split("large"));
        cases.Run("each side adds an output of the graph itself", () => Check.That(Merger.Merge(Graph("output x"), Graph("output x", "output y"), Graph("output x", "output z")).Text != null, "It asked"));

        // --- Two sources in a block ---

        string Compared(string source) => Graph(["step a id=a1 {", "  left {", .. source.Length == 0 ? Array.Empty<string>() : [$"    {source}"], "    connection x", "  }", "}"]);
        Asks("both take the same source out of a block, and put another one there", Compared("query \"SELECT 1\""), Compared("procedure \"dbo.X\""), "#a1|left instead of table", "The settings of left of step a. You put query \"SELECT 1\" in the place of table. They put procedure \"dbo.X\" in the place of table", Compared("table \"dbo.Sales\""));
        Asks("each side gives a block its first source", Compared("query \"SELECT 1\""), Compared("table \"dbo.X\""), "#a1|left source", "What left of step a reads. You gave it query \"SELECT 1\". They gave it table \"dbo.X\"", Compared(""));
        string InCatch(string source) => Graph("sequence p id=p1 {", "  catch {", $"    {source}", "    connection x", "  }", "} // p");
        Asks("the same in a lane", InCatch("query 1"), InCatch("procedure 1"), "#p1/catch instead of table", "The settings of catch of sequence p", InCatch("table 1"));

        // --- Keep going ---

        string Keeps(string keep, params string[] wires) => Graph([.. new[] { "sequence p id=p1 {", keep, "  step a id=a1", "  step x id=x1", "  step b id=b1 {", "    after x on=success" }.Where(one => one.Length > 0), .. wires.Select(wire => $"    after {wire}"), "  }", "} // p"]);
        const string Keep = "  keep-going #true";
        Asks("one side takes Keep going away, and the other side the wire that does the same", Keeps("", "a on=any"), Keeps(Keep), "runs #b1", "When step b runs. You let it run if step a fails. They let it run if step a fails. In the merged file, step b runs if step a fails only if it has begun by then", Keeps(Keep, "a on=any"));
        Asks("the same, and Keep going is only switched to false", Keeps("  keep-going #false", "a on=any"), Keeps(Keep), "runs #b1", "only if it has begun by then", Keeps(Keep, "a on=any"));
        File("a wire taken away where nothing keeps going", Keeps("", "a on=any").Replace("step x id", "step x tool=t id"), Keeps(""), Keeps("").Replace("step x id", "step x tool=t id"), Keeps("", "a on=any"));
        File("Keep going taken away, and nothing else that did the same", Keeps("").Replace("step x id", "step x tool=t id"), Keeps(Keep), Keeps("").Replace("step x id", "step x tool=t id"), Keeps(Keep));
        string Rare(bool isRare, bool hasNew) => Graph([.. new[] { "step a id=a1", "step b id=b1 {", isRare ? "  after a on=failure" : "", "}", hasNew ? "step n id=n1 {\n    after a on=success\n  }" : "" }.Where(one => one.Length > 0)]);
        File("a step that runs only after a failure now, and a new step that can fail too", Rare(true, false), Rare(false, true), Rare(true, true), Rare(false, false));
        string InLane(string keep, params string[] wires) => Keeps(keep, wires).Replace("    step a id=a1\n", "    finally {\n    step a id=a1\n", StringComparison.Ordinal).Replace("  } // p", "  }\n  } // p", StringComparison.Ordinal);
        Asks("the same in a lane of the container", InLane("", "a on=any"), InLane(Keep), "runs #b1", "only if it has begun by then", InLane(Keep, "a on=any"));
        string Nested(string outer, string inner) => Graph([.. new[] { "sequence p id=p1 {", outer, "  sequence q id=q1 {", inner, "    step a id=a1", "  } // q", "} // p" }.Where(one => one.Length > 0)]);
        File("Keep going in a container and in the one around it, and each side takes away one", Nested("", "  " + Keep), Nested(Keep, ""), Nested("", ""), Nested(Keep, "  " + Keep));
        string Whole(string keep, params string[] last) => Graph([.. new[] { keep, "step a id=a1", "step x id=x1" }.Where(one => one.Length > 0), .. last]);
        string[] behindX = ["step n id=n1 {", "  after x on=success", "}"];
        File("Keep going taken away from the whole graph, and a new step", Whole(""), Whole("keep-going #true", behindX), Whole("", behindX), Whole("keep-going #true"));
        Asks("a new step that ran for sure, and a wire that blocks it now", Graph("keep-going #true", "step a id=a1", "step b id=b1 {", "  after a on=success", "}"), Graph("keep-going #true", "step a id=a1", "step b id=b1", "step n id=n1 {", "  after b on=success", "}"), "runs #n1", "In the merged file, step n does not run if step a fails", Graph("keep-going #true", "step a id=a1", "step b id=b1"));
        string Items(string keep, bool hasCatch) => Graph([.. new[] { "for-each l in=x id=l1 {", keep, "  sequence q id=q1 {", "    step a id=a1", hasCatch ? "    catch {\n        step m id=m1\n      }" : "", "  } // q", "} // l" }.Where(one => one.Length > 0)]);
        Asks("a loop goes on after a failed item because it keeps going, or because of a catch, and each side takes away one", Items("", true), Items(Keep, false), "runs #l1", "In the merged file, for-each l runs if step a fails only for the items that have begun by then", Items(Keep, true));

        // --- The same thing on two levels ---

        string Levels(string outer, string inner, string own = "") => Graph([.. new[] { "sequence p id=p1 {", outer, "  sequence q id=q1 {", inner, "    step a id=a1 {", own, "    }", "  } // q", "} // p" }.Where(one => one.Length > 0)]);
        const string Outer1 = "  one-transaction warehouse", Inner1 = "    one-transaction warehouse", Outer2 = "  catch {\n    }", Inner2 = "    catch {\n      }", Outer3 = "  time-limit \"1h\"", Own3 = "      time-limit \"1h\"";
        Asks("a transaction in another one, and each side takes away one", Levels("", Inner1), Levels(Outer1, ""), "level #q1 one-transaction", "The one-transaction for sequence q. You took away one-transaction warehouse of sequence p. They took away one-transaction warehouse of sequence q. In the merged file, there is none any more", Levels(Outer1, Inner1));
        Asks("a time limit of a step and one around it, and each side takes away one", Levels("", "", Own3), Levels(Outer3, "", ""), "level #a1 time-limit", "The time-limit for step a", Levels(Outer3, "", Own3));
        Asks("a catch in another one, and each side takes away one", Levels("", Inner2), Levels(Outer2, ""), "level #q1 catch", "The catch for sequence q. You took away catch of sequence p", Levels(Outer2, Inner2));
        // Two containers around a step, with a sequence between them. Without a word, one is not there.
        string Twice(string outer, string inner) => Graph([.. new[] { outer, "sequence p id=p1 {", inner, "step a id=a1", inner.Length > 0 ? "}" : "", "}", outer.Length > 0 ? "}" : "" }.Where(one => one.Length > 0)]);
        const string If1 = "if \"late\" id=i1 {", If2 = "if \"late\" id=i2 {", Loop1 = "for-each l in=\"x\" id=l1 {", Loop2 = "for-each k in=\"y\" id=k1 {";
        Asks("an if in another one, and each side takes away one", Twice(If1, ""), Twice("", If2), "level #a1 condition", "The condition for step a. You took away if \"late\" id=i2. They took away if \"late\" id=i1. In the merged file, there is none any more", Twice(If1, If2));
        Asks("the same, and each side makes a sequence of one", Twice(If1, "sequence q id=i2 {"), Twice("sequence o id=i1 {", If2), "level #i2 condition", "there is none any more", Twice(If1, If2));
        Asks("one if taken away, and the condition of the other one changed", Twice(If1.Replace("late", "true"), If2), Twice(If1, ""), "level #a1 condition", "You changed if \"late\" id=i1 to if \"true\" id=i1. They took away if \"late\" id=i2. In the merged file, there is only if \"true\" id=i1", Twice(If1, If2));
        Asks("each side changes another condition of two", Twice(If1.Replace("late", "true"), If2), Twice(If1, If2.Replace("late", "true")), "level #i2 condition", "there is only if \"true\" id=i2 and if \"true\" id=i1", Twice(If1, If2));
        Asks("a while in another one, and each side takes away one", Twice(If1.Replace("if", "while"), ""), Twice("", If2.Replace("if", "while")), "level #a1 condition, level #a1 loop", "The condition for step a", Twice(If1.Replace("if", "while"), If2.Replace("if", "while")));
        Asks("a loop in another one, and each side takes away one", Twice(Loop1, ""), Twice("", Loop2), "level #a1 loop", "They took away for-each l in=\"x\" id=l1", Twice(Loop1, Loop2));
        string Case(string outer, string one, string two) => Graph([.. new[] { outer, "switch \"x\" id=s1 {", "case \"one\" {", one, "}", "case \"two\" {", two, "}", "}", outer.Length > 0 ? "}" : "" }.Where(line => line.Length > 0)]);
        Asks("a step put into another case, and the if around the switch taken away", Case("", "step a id=a1", ""), Case(If1, "", "step a id=a1"), "level #a1 condition", "They changed switch \"x\" id=s1 with case \"one\" to switch \"x\" id=s1 with case \"two\"", Case(If1, "step a id=a1", ""));
        string CatchUnderIf(string outer, bool isIn) => Graph([.. new[] { outer, "sequence p id=p1 {", "step b id=b1", "catch {", isIn ? "step a id=a1" : "", "}", isIn ? "" : "step a id=a1", "}", outer.Length > 0 ? "}" : "" }.Where(line => line.Length > 0)]);
        Asks("a step taken out of a catch, and the if around it taken away", CatchUnderIf("", true), CatchUnderIf(If1, false), "level #a1 condition", "They took away catch of sequence p", CatchUnderIf(If1, true));
        File("one of two conditions changed, and another tool for the step", Twice(If1.Replace("late", "true"), If2), Twice(If1, If2).Replace("step a id", "step a tool=t id"), Twice(If1.Replace("late", "true"), If2).Replace("step a id", "step a tool=t id"), Twice(If1, If2));
        File("both take the same if away, and one of them changes the other one", Twice(If1, ""), Twice(If1.Replace("late", "true"), ""), Twice(If1.Replace("late", "true"), ""), Twice(If1, If2));
        Asks("a transaction taken away, and the one around it moved to another connection", Levels(Outer1, ""), Levels(Outer1.Replace("warehouse", "sales"), Inner1), "level #q1 one-transaction", "They changed one-transaction warehouse of sequence p to one-transaction sales of sequence p. In the merged file, there is only one-transaction sales of sequence p", Levels(Outer1, Inner1));
        Asks("a time limit taken away from a step, and the one around it changed", Levels(Outer3, "", ""), Levels(Outer3.Replace("1h", "10h"), "", Own3), "level #a1 time-limit", "there is only time-limit \"10h\" of sequence p", Levels(Outer3, "", Own3));
        string Loops(string name, string outer, string inner) => Graph([.. new[] { $"step {name} id=o1", outer, "sequence p id=p1 {", inner, "step a id=a1", inner.Length > 0 ? "}" : "", "}", "}" }.Where(one => one.Length > 0)]);
        const string From = "for-each l from=x.Rows id=l1 {", In = "for-each l in=\"x.Rows\" id=l1 {", Inner = "for-each k in=\"z\" id=k1 {";
        File("a loop taken away, and the one around it reads a step that gets another name", Loops("x", From, ""), Loops("y", From.Replace("x.", "y."), Inner), Loops("y", From.Replace("x.", "y."), ""), Loops("x", From, Inner));
        File("the same, with a loop whose C# finds nothing after the rename", Loops("x", In, ""), Loops("y", In, Inner), Loops("y", In, ""), Loops("x", In, Inner));
        const string OneConnection = "    keep-one-connection warehouse";
        Asks("one connection kept in a transaction, and each side takes away one", Levels(Outer1, ""), Levels("", OneConnection), "level #q1 one-transaction", "You took away keep-one-connection warehouse of sequence q. They took away one-transaction warehouse of sequence p", Levels(Outer1, OneConnection));
        Asks("the same in one container", Levels(Outer1, ""), Levels(OneConnection[2..], ""), "level #p1 one-transaction", "there is none any more", Levels(Outer1 + "\n  " + OneConnection[2..], ""));
        string InLine(bool isOuter, bool isInner) => Levels("", "").Replace("p id", isOuter ? "p one-transaction=#true id" : "p id").Replace("q id", isInner ? "q one-transaction=#true id" : "q id");
        Asks("two transactions in the first lines, and each side takes away one", InLine(true, false), InLine(false, true), "level #q1 one-transaction", "You took away one-transaction=#true of sequence q", InLine(true, true));
        File("two binds with other names, one in a loop and one in its step", Levels("  bind x \"1\"", "", ""), Levels("", "", "      bind y \"1\""), Levels("", "", ""), Levels("  bind x \"1\"", "", "      bind y \"1\""));
        File("only one of two transactions taken away", Levels("", Inner1), Levels(Outer1, Inner1).Replace("step a id", "step a tool=t id"), Levels("", Inner1).Replace("step a id", "step a tool=t id"), Levels(Outer1, Inner1));

        // --- What one side took away, and the other side put on another level ---

        string Under(string p, string inner) => Graph([.. new[] { p, "step x id=x1", inner, "step a id=a1", inner.Length > 0 ? "}" : "", "}" }.Where(one => one.Length > 0)]);
        const string P = "sequence p id=p1 {";
        Asks("a condition moved outward, and taken away", Under("if \"late\" id=p1 {", ""), Under(P, ""), "level #a1 condition", "The condition for step a. You took away if \"late\" id=i1 and put if \"late\" id=p1 there. They took away if \"late\" id=i1. In the merged file, there is still if \"late\" id=p1", Under(P, "if \"late\" id=i1 {"));
        Asks("the same, and the one further out has other words", Under("if \"late || last\" id=p1 {", ""), Under(P, ""), "level #a1 condition", "there is still if \"late || last\" id=p1", Under(P, "if \"late\" id=i1 {"));
        Asks("the same condition put further out too, and taken away further in", Under("if \"late\" id=p1 {", "if \"late\" id=i1 {"), Under(P, ""), "level #a1 condition", "You put if \"late\" id=p1 there. They took away if \"late\" id=i1", Under(P, "if \"late\" id=i1 {"));
        File("another condition put further out, and the one further in taken away", Under("if \"last\" id=p1 {", "if \"late\" id=i1 {"), Under(P, ""), Under("if \"last\" id=p1 {", ""), Under(P, "if \"late\" id=i1 {"));
        string Pair(string p, string first, string last) => Graph([.. new[] { p, first, "step a id=a1", "step b id=b1", last, "}" }.Where(one => one.Length > 0)]);
        Asks("the same with two steps is one question", Pair("if \"late\" id=p1 {", "", ""), Pair(P, "", ""), "level #a1 #b1 condition", "The condition for step a and step b. You took away", Pair(P, "if \"late\" id=i1 {", "}"));
        File("a condition moved outward by both", Under("if \"late\" id=p1 {", ""), Under("if \"late\" id=p1 {", "").Replace("step x id", "step x tool=t id"), Under("if \"late\" id=p1 {", "").Replace("step x id", "step x tool=t id"), Under(P, "if \"late\" id=i1 {"));
        string NextTo(string first, string second, bool isMoved) => Graph([.. new[] { first, "step x id=x1", isMoved ? "" : "step a id=a1", "}", second, "step y id=y1", isMoved ? "step a id=a1" : "", "}" }.Where(one => one.Length > 0)]);
        foreach (var (kind, from, to) in new[] { ("condition", "if \"late\" id=i1 {", "if \"late\" id=i2 {"), ("loop", "for-each l in=\"x\" id=i1 {", "for-each k in=\"x\" id=i2 {"), ("time-limit", "sequence l id=i1 {\n    time-limit \"1h\"", "sequence k id=i2 {\n    time-limit \"2h\""), ("catch", "sequence l id=i1 {\n    catch {\n    }", "sequence k id=i2 {\n    catch {\n    }"), ("keep-going", "sequence l id=i1 {\n    keep-going #true", "sequence k id=i2 {\n    keep-going #true") })
            Asks($"a step moved into another container with a {kind}, and the first one taken away", NextTo(from, to, true), NextTo("sequence l id=i1 {", to, false), $"level #a1 {kind}", $"The {kind} for step a. You took away", NextTo(from, to, false));
        foreach (var setting in new[] { "time-limit \"1h\"", "retry 3", "connection warehouse", "one-transaction warehouse" })
        {
            Asks($"{setting} moved from a step to the container around it, and taken away", Levels("", "    " + setting), Levels("", ""), $"level #a1 {setting.Split(' ')[0]}", $"You took away {setting} of step a and put {setting} of sequence q there. They took away {setting} of step a. In the merged file, there is still {setting} of sequence q", Levels("", "", "      " + setting));
            Asks($"{setting} moved further out, and taken away", Levels("  " + setting, ""), Levels("", ""), $"level #q1 {setting.Split(' ')[0]}", $"there is still {setting} of sequence p", Levels("", "    " + setting));
        }
        Asks("a time limit written as a property, and taken away", Levels("", "").Replace("a id", "a time-limit=\"1h\" id"), Levels("", ""), "level #a1 time-limit", "there is still time-limit=\"1h\" of step a", Levels("", "", Own3));
        File("a time limit moved outward, and another name for the step", Levels(Outer3, ""), Levels("", "", Own3).Replace("step a id", "step z id"), Levels(Outer3, "").Replace("step a id", "step z id"), Levels("", "", Own3));
        Asks("each side makes a loop over the same list, on another level", Levels("", "").Replace("sequence p id", "for-each p in=\"x\" id"), Levels("", "").Replace("sequence q id", "for-each q in=\"x\" id"), "level #q1 loop", "You put for-each p in=\"x\" id=p1 there. They put for-each q in=\"x\" id=q1 there. In the merged file, there is for-each q in=\"x\" id=q1 and for-each p in=\"x\" id=p1", Levels("", ""));
        string KeptBy(bool isWhole, bool hasBox) => Graph([.. new[] { isWhole ? Keep : "", hasBox ? "sequence p id=p1 {\n    " + Keep : "", "step a id=a1", "step b id=b1", hasBox ? "}" : "" }.Where(one => one.Length > 0)]);
        Asks("Keep going of the whole graph taken away, and the container unwrapped that has it too", KeptBy(true, false), KeptBy(false, true), "level #a1 #b1 keep-going", "In the merged file, there is none any more", KeptBy(true, true));
        string OverList(string list, bool isOuter, bool isInner) => (isInner ? Levels("", "").Replace("sequence q id", $"for-each q in=\"{list}\" id") : Levels("", "")).Replace("sequence p id", isOuter ? $"for-each p in=\"{list}\" id" : "sequence p id");
        File("each side makes a loop over another list", OverList("x", true, false), OverList("y", false, true), OverList("x", true, false).Replace("sequence q id", "for-each q in=\"y\" id"), Levels("", ""));
        File("both make the same loop, and one of them another one in it", OverList("x", true, false), OverList("x", true, true), OverList("x", true, true), Levels("", ""));
        Asks("each side adds the same retry on another level", Levels("  retry 3", ""), Levels("", "    retry 3"), "level #q1 retry", "there is retry 3 of sequence q and retry 3 of sequence p", Levels("", ""));
        File("each side adds the same time limit on another level", Levels(Outer3, ""), Levels("", "  " + Outer3), Levels(Outer3, "  " + Outer3), Levels("", ""));
        string Filled(string first, string second) => Graph([.. new[] { "var n value=0", "step a id=a1 {", first, "}", "step b id=b1 {", "  after a on=success", second, "}", "step c id=c1 {", "  after b on=success", "  bind v from=n", "}" }.Where(one => one.Length > 0)]);
        Asks("a variable filled by another step, and by none", Filled("", "  into n"), Filled("", ""), "value #c1|bind = Text v /var n|", "You have it so that it has the value of step b. They have it so that no step has filled it. In the merged file, step c runs then, and it has the value of step b", Filled("  into n", ""));

        // --- What a graph or a container hands out at its end ---

        string Ends(string output, string first, string second, string on = "success", params string[] more) => Graph([.. new[] { output, "var n value=0", "step a id=a1 {", first, "}", "step b id=b1 {", $"  after a on={on}", second, "}" }.Where(one => one.Length > 0), .. more]);
        const string Total = "output total from=n", CountOfB = "output total from=b.Count";
        Asks("an output of the graph, and another step fills its variable", Ends(Total, "  into n", ""), Ends("", "  into n", "  into n"), "source graph|output = Text total /var n|", "it would give the value of step b", Ends("", "  into n", ""));
        Asks("the same, and no step fills it any more", Ends(Total, "  into n", ""), Ends("", "", ""), "source graph|output = Text total /var n|", "a value that no step before it fills", Ends("", "  into n", ""));
        Asks("an output of the graph, and its step runs only after a failure", Ends(CountOfB, "", ""), Ends("", "", "", "failure"), "value graph|output = Text total #b1|.Count", "In the merged file, graph g ends well then, and that step has not succeeded, so there is no value", Ends("", "", ""));
        Asks("the same output with C#", Ends("output total value=\"b.Count + 1\"", "", ""), Ends("", "", "", "failure"), "value graph|output = Text total #b1|.Count", "there is no value", Ends("", "", ""));
        Asks("the same with the rows of an output in its block", Ends("output good type=rows {\n    in rows from=b.rows\n  }", "", ""), Ends("", "", "", "failure"), "value graph|output = Text good|in = Text rows #b1|.rows", "there is no value", Ends("", "", ""));
        string InBox(string box, string result, string on, params string[] last) => Graph([.. new[] { box, result, "  step b id=b1", "  step c id=c1 {", $"    after b on={on}", "  }" }.Where(one => one.Length > 0), .. last, "}"]);
        const string Each = "for-each p in=x id=p1 {";
        Asks("a result of a loop, and its step runs only after a failure", InBox(Each, "  result total from=c.Count combine=sum", "success"), InBox(Each, "", "failure"), "value #p1|result = Text total #c1|.Count", "for-each p ends well then, and that step has not succeeded", InBox(Each, "", "success"));
        Asks("an output of a sequence, and a new catch takes the error of its step", InBox(P, "  output total from=c.Count", "success"), InBox(P, "", "success", "  catch {", "  }"), "value #p1|output = Text total #c1|.Count", "What c.Count gives to output of p if step b fails. You do not let sequence p end well then", InBox(P, "", "success"));
        string InSplit(bool hasCatch, bool reads) => Graph([.. new[] { "sequence p id=p1 {", "  step a id=a1", hasCatch ? "  catch {\n    }" : "", "}", "step k id=k1 {", "  after p on=success", reads ? "  output big value=\"p.a.Count\"" : "", "}" }.Where(one => one.Length > 0)]);
        Asks("an output of a step is read when the step runs", InSplit(false, true), InSplit(true, false), "value #k1|output = Text big #a1|.Count", "In the merged file, step k runs then, and that step has not succeeded", InSplit(false, false));
        File("the output of a step that can fail", Ends(CountOfB, "", ""), Ends("", "", "").Replace("step a id", "step a tool=t id"), Ends(CountOfB, "", "").Replace("step a id", "step a tool=t id"), Ends("", "", ""));
        File("a list from a variable, which a step in the loop fills later", InBox("for-each p from=n id=p1 {", "", "success").Replace("  for-each", "  var n value=0\n  for-each"), InBox(Each, "", "success").Replace("step b id=b1", "step b id=b1 {\n      into n\n    }").Replace("  for-each", "  var n value=0\n  for-each"), InBox("for-each p from=n id=p1 {", "", "success").Replace("step b id=b1", "step b id=b1 {\n      into n\n    }").Replace("  for-each", "  var n value=0\n  for-each"), InBox(Each, "", "success").Replace("  for-each", "  var n value=0\n  for-each"));
        File("each side adds a result to a loop", InBox(Each, "  result one from=b.x", "success"), InBox(Each, "  result two from=c.x", "success"), InBox(Each, "  result one from=b.x\n    result two from=c.x", "success"), InBox(Each, "", "success"));

        // --- The same value over another name ---

        string ReadBy(string first, string second, string line) => Graph([.. new[] { "var n value=0", "step a id=a1 {", first, "}", "step b id=b1 {", "  after a on=success", second, "}", line.StartsWith("for-each", StringComparison.Ordinal) ? line : "step r id=r1 {", "  after b on=success", line.StartsWith("for-each", StringComparison.Ordinal) ? "" : line, "}" }.Where(one => one.Length > 0)]);
        const string IntoN = "  into n", FromN = "  bind v from=n", FromA = "  bind v from=a.x";
        Asks("a step read and no longer the variable that it fills, and another step fills it", ReadBy(IntoN, "", FromA), ReadBy(IntoN, IntoN, FromN), "behind #r1|bind = Text v", "Where bind v of step r gets its value from. You let it come from step a. They do not let it come from step a any more. In the merged file, it still comes from step a", ReadBy(IntoN, "", FromN));
        Asks("the same with the list of a loop", ReadBy(IntoN, "", "for-each r in=\"a.Rows\" id=r1 {"), ReadBy(IntoN, IntoN, "for-each r in=n id=r1 {"), "behind #r1", "it still comes from step a", ReadBy(IntoN, "", "for-each r in=n id=r1 {"));
        File("another step read than the one that fills the variable", ReadBy(IntoN, "", "  bind v from=b.x"), ReadBy(IntoN, IntoN, FromN), ReadBy(IntoN, IntoN, "  bind v from=b.x"), ReadBy(IntoN, "", FromN));
        File("a step read and no longer its variable, and nobody else fills it", ReadBy(IntoN, "", FromA), ReadBy(IntoN, "", FromN).Replace("step b id", "step b tool=t id"), ReadBy(IntoN, "", FromA).Replace("step b id", "step b tool=t id"), ReadBy(IntoN, "", FromN));
        string RowsBy(string x, string w) => Graph("dataflow f id=f1 {", "  step s id=s1 {", "    output big", "    output small", "  }", "  step x id=x1 {", $"    in rows from={x}", "  }", "  step y id=y1 {", "    in rows from=x.rows", "  }", "  step w id=w1 {", $"    in rows from={w}", "  }", "} // f");
        Asks("rows read one step further back, and that step reads other ones", RowsBy("s.big", "s.big"), RowsBy("s.small", "x.rows"), "behind #w1|in = Text rows", "You let it come from big of step s. They do not let it come from big of step s any more. In the merged file, it still comes from big of step s", RowsBy("s.big", "x.rows"));
        Asks("the same over two steps", RowsBy("s.big", "s.big"), RowsBy("s.small", "y.rows"), "behind #w1|in = Text rows", "it still comes from big of step s", RowsBy("s.big", "y.rows"));
        File("rows read one step further back, and other rows for a step that read the same", RowsBy("s.big", "s.small"), RowsBy("s.small", "x.rows"), RowsBy("s.small", "s.small"), RowsBy("s.big", "x.rows"));
        const string Thrice = "step t id=t1 {\n    after r on=success\n    bind w from=r.x\n  }";
        Asks("what is behind such a line is no question of its own", ReadBy(IntoN, "", FromA).Replace("\n}\n", "\n  " + Thrice + "\n}\n"), ReadBy(IntoN, IntoN, FromN).Replace("\n}\n", "\n  " + Thrice + "\n}\n"), "behind #r1|bind = Text v", "it still comes from step a", ReadBy(IntoN, "", FromN).Replace("\n}\n", "\n  " + Thrice + "\n}\n"));
        Asks("a step read directly, and the step between no longer reads it", ReadBy("", "  bind q from=a.x", FromA), ReadBy("", "", "  bind v from=b.x"), "behind #r1|bind = Text v", "it still comes from step a.", ReadBy("", "  bind q from=a.x", "  bind v from=b.x"));
        Asks("the same, and that step only undoes it now", ReadBy("", "  bind q from=a", "  bind v from=a"), ReadBy("", "  undoes a", "  bind v from=b.x"), "behind #r1|bind = Text v", "it still comes from step a.", ReadBy("", "  bind q from=a", "  bind v from=b.x"));
        string EachOther(string s, bool hasNew) => Graph([.. new[] { "step s id=s1", "step t id=t1", "step b id=b1 {", "  bind v from=c.x", $"  bind w from={s}.x", "}", "step c id=c1 {", "  bind v from=b.x", hasNew ? "  bind z from=s.x" : "", "}" }.Where(one => one.Length > 0)]);
        Asks("two steps that read each other", EachOther("s", true), EachOther("t", false), "behind #b1|bind = Text v, behind #c1|bind = Text v", "it still comes from step s", EachOther("s", false));
        File("a step that only names another one with undoes", ReadBy("", "  undoes a", "  bind v from=b.x"), ReadBy("", "", "  bind v from=b.x").Replace("step a id", "step a tool=t id"), ReadBy("", "  undoes a", "  bind v from=b.x").Replace("step a id", "step a tool=t id"), ReadBy("", "", "  bind v from=b.x"));

        // --- An output that is not there ---

        string Hands(bool has, params string[] last) => Graph([.. new[] { "step s id=s1 {", "  output small", has ? "  output big" : "", "}" }.Where(one => one.Length > 0), .. last]);
        string[] uses = ["step t id=t1 {", "  after s on=success", "  bind v from=s.big.x", "}"];
        Asks("an output taken away, and read by a new step", Hands(false), Hands(true, uses), "#t1|bind = Text v", "They mean the output big of the step s (s1) by s.big.x. In the merged file, s.big.x would mean an output that the step s (s1) does not have", Hands(true));
        Asks("the same output read in C#", Hands(false), Hands(true, uses[0], uses[1], "  bind v value=\"s.big + 1\"", "}"), "#t1|bind = Text v", "would mean an output that the step s (s1) does not have", Hands(true));
        File("an output taken away that a step reads all the same", Hands(false, uses), Hands(true, uses).Replace("step t id", "step t tool=x id"), Hands(false, uses).Replace("step t id", "step t tool=x id"), Hands(true, uses));

        // --- A container without a name ---

        string[] nameless = ["if \"x\" id=s1 {", plain[1], "} // if"], turning = ["while \"x\" id=s1 {", plain[1], "} // while"];
        File("a sequence that becomes an if", Graph(nameless), Graph([.. plain, .. b]), Graph([.. nameless, .. b]), Graph(plain));
        File("the same, and nobody else changed anything", Graph(nameless), Graph(plain), Graph(nameless), Graph(plain));
        File("the same, with its old name behind the brace", Graph(nameless[0], nameless[1], plain[2]), Graph([.. plain, .. b]), Graph([nameless[0], nameless[1], plain[2], .. b]), Graph(plain));
        File("an if that becomes a while", Graph(turning), Graph([.. nameless, .. b]), Graph([.. turning, .. b]), Graph(nameless));
        File("an if that becomes a sequence", Graph(plain), Graph([.. nameless, .. b]), Graph([.. plain, .. b]), Graph(nameless));

        // --- The closing line ---

        string[] byHand = ["sequence r id=s1 {", "  step a id=a1", "} // s"];
        File("a container renamed by hand, with its old name behind the brace", Graph(byHand), Graph([.. plain, .. b]), Graph([.. byHand, .. b]), Graph(plain));
        File("the same, and the other side writes that line in another way", Graph(byHand), Graph(plain[0], plain[1], "}  // s"), Graph(byHand[0], byHand[1], "}  // r"), Graph(plain));
        File("both rename it alike, and one of them leaves the old name behind the brace", Graph(byHand), Graph(byHand[0], byHand[1], "} // r"), Graph(byHand[0], byHand[1], "} // r"), Graph(plain));
        File("both write that line alike in another way, and one of them renames the container", Graph(byHand[0], byHand[1], "}  // s"), Graph(plain[0], plain[1], "}  // s"), Graph(byHand[0], byHand[1], "}  // s"), Graph(plain));
        File("the same, and only its indentation is another one", Graph(byHand).Replace("  } // s", "} // s"), Graph(plain).Replace("  } // s", "} // s"), Graph(byHand).Replace("  } // s", "} // s"), Graph(plain));
        File("a container that gets the name which stands behind its brace", Graph("sequence r id=s1 {", plain[1], "}  // s"), Graph(plain), Graph(plain[0], plain[1], "}  // s"), Graph(byHand));
        File("only the indentation of a closing brace", "graph g id=g1 {\n  sequence s id=s1 {\n    x 1\n} // s\n}\n", "graph g id=g1 {\n  sequence s id=s1 {\n    x 2\n  } // s\n}\n", "graph g id=g1 {\n  sequence s id=s1 {\n    x 2\n} // s\n}\n", "graph g id=g1 {\n  sequence s id=s1 {\n    x 1\n  } // s\n}\n");
        File("only the indentation of a note", "graph g id=g1 {\n// one\n// two\n  step s id=s1\n}\n", "graph g id=g1 {\n  // one\n  // two\n  step t id=s1\n}\n", "graph g id=g1 {\n// one\n// two\n  step t id=s1\n}\n", "graph g id=g1 {\n  // one\n  // two\n  step s id=s1\n}\n");

        string Beside(string brace, string note, bool isWrapped, string tool = "t") => isWrapped
            ? $"graph g id=g1 {{\n  sequence w id=w1 {{\n    // one\n{note}// two\n    step s id=s1 {{\n      x 1\n{brace}}}\n  }} // w\n  step t tool={tool} id=t1\n}}\n" : $"graph g id=g1 {{\n  // one\n{note}// two\n  step s id=s1 {{\n    x 1\n{brace}}}\n  step t tool={tool} id=t1\n}}\n";
        File("both move a closing brace to the left, and one of them wraps the step", Beside("", "  ", false, "u"), Beside("", "    ", true), Beside("", "    ", true, "u"), Beside("  ", "  ", false));
        File("both move a line of a note to the left, and one of them wraps the step", Beside("  ", "", false, "u"), Beside("    ", "", true), Beside("    ", "", true, "u"), Beside("  ", "  ", false));
        File("a closing brace and a note that were left of the step before, and one side wraps it", Beside("", "", false, "u"), Beside("", "", true), Beside("", "", true, "u"), Beside("", "", false));

        const string OnTwoLines = "graph g id=g1 {\n  step s id=s1 \\\ntool=t\n  step t id=t1\n}\n", WrappedOnTwo = "graph g id=g1 {\n  sequence w id=w1 {\n    step s id=s1 \\\ntool=t\n  } // w\n  step t id=t1\n}\n";
        File("a first line that goes on left of the step, and one side wraps the step", WrappedOnTwo, OnTwoLines.Replace("id=t1", "id=t1 // y"), WrappedOnTwo.Replace("id=t1", "id=t1 // y"), OnTwoLines);
        string Deep(string space) => $"graph g id=g1 {{\n{space}step s id=s1 {{\n{space}  x 1\n}}\n}}\n";
        File("both move a step to the right, one of them further, and its closing brace stays on the left", Deep("    "), Deep("      "), Deep("      "), Deep("  "));

        // --- What two steps have to do with each other ---

        // Load, check and save by the container that each of them is in, in the order of the file. Each container has its lines first.
        string Bound(string head, string setting, string[] before, string[] inside, string[] behind) =>
            Graph([.. before.Select(name => $"step {name} id={name}1"), $"{head} id=p1 {{", .. setting.Length == 0 ? [] : new[] { "  " + setting }, .. setting == "catch {" ? new[] { "  }" } : [], .. inside.Select(name => $"  step {name} id={name}1"), "} // " + (head[0] is 'i' or 'w' ? head.Split(' ')[0] : "p"), .. behind.Select(name => $"step {name} id={name}1")]);
        foreach (var (head, setting, says) in new[] { ("sequence p", "one-transaction warehouse", "sequence p with one-transaction warehouse"), ("sequence p", "keep-one-connection warehouse", "sequence p with keep-one-connection warehouse"), ("sequence p", "retry 3", "sequence p with retry 3"), ("sequence p", "time-limit \"1h\"", "sequence p with time-limit \"1h\""), ("sequence p", "catch {", "sequence p with its catch"), ("sequence p one-transaction=#true", "", "sequence p with one-transaction=#true"), ("for-each p in=\"list\"", "", "for-each p"), ("if \"late\"", "", "if"), ("while \"late\"", "", "while") })
        {
            string Is(string[] before, string[] inside, params string[] behind) => Bound(head, setting, before, inside, behind);
            var text = setting.Length > 0 ? setting : head;
            Asks($"a step put to another one, which the other side takes away, in {text}", Is(["load"], ["check"], "save"), Is([], ["load", "check", "save"]), "together #p1 #load1 #save1",
                $"That step load and step save are together in {says}. You do not have them together. They have them together. In the merged file, they would not be together there", Is([], ["load", "check"], "save"));
            Asks($"the same with a new step, in {text}", Is(["load"], ["check"]), Is([], ["load", "check", "save"]), "together #p1 #load1 #save1", "You do not have all of them. They have them together", Is([], ["load", "check"]));
            File($"a step taken out of a container, and nobody put another one to it, in {text}", Is(["load"], ["check"], "save"), Is([], ["load", "check"], "save", "more"), Is(["load"], ["check"], "save", "more"), Is([], ["load", "check"], "save"));
        }
        Asks("two steps put to another one, which the other side takes away", Bound("sequence p", "retry 3", ["load"], ["check"], ["save", "tell"]), Bound("sequence p", "retry 3", [], ["load", "check", "save", "tell"], []), "together #p1 #load1 #save1 #tell1", "That step load and step save and step tell are together", Bound("sequence p", "retry 3", [], ["load", "check"], ["save", "tell"]));
        File("a step put to another one, which the other side takes out of a plain sequence", Bound("sequence p", "", ["load"], ["check"], ["save"]), Bound("sequence p", "", [], ["load", "check", "save"], []), Bound("sequence p", "", ["load"], ["check", "save"], []), Bound("sequence p", "", [], ["load", "check"], ["save"]));
        string TwoDeep(string inner, string outer) => Graph("sequence r id=r1 {", "  one-transaction warehouse", $"  sequence p id=p1 {{", "    one-transaction warehouse", inner, "  } // p", outer, "} // r").Replace("  \n", "");
        File("the same in a transaction with one around it that holds both", TwoDeep("    step check id=check1", "  step load id=load1\n    step save id=save1"), TwoDeep("    step check id=check1\n      step load id=load1\n      step save id=save1", ""), TwoDeep("    step check id=check1\n      step save id=save1", "  step load id=load1"), TwoDeep("    step check id=check1\n      step load id=load1", "  step save id=save1"));
        string InCases(string one, string two) => Graph(["switch \"x\" id=w1 {", "  case \"1\" {", "    step check id=check1", .. one.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(name => $"    step {name} id={name}1"), "  }", "  case \"2\" {", .. two.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(name => $"    step {name} id={name}1"), "  }", "} // switch"]);
        Asks("each side puts another one of two steps into the case of the other one", InCases("", "save load"), InCases("load save", ""), "together #w1/case 1 #load1 #save1, together #w1/case 2 #load1 #save1", "are together in case \"1\" of switch. You do not have them together. They have them together", InCases("load", "save"));
        string Late(string one, string two, string behind) => Graph(["if \"late\" id=o1 {", "  switch \"x\" id=w1 {", "    case \"1\" {", .. one.Split(' ').Select(name => $"      step {name} id={name}1"), "    }", "    case \"2\" {", .. two.Split(' ').Select(name => $"      step {name} id={name}1"), "    }", "  } // switch", "} // if", .. behind.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(name => $"step {name} id={name}1")]);
        Asks("a step in another case than the one that the other side takes away, in an if around both", Late("check", "tell", "save load"), Late("check load", "tell save", ""), "together #o1 #load1 #save1", "That step load and step save are together in if.", Late("check load", "tell", "save"));
        string[] Transaction(string name, params string[] inside) => [$"sequence {name} id={name}1 {{", "  one-transaction warehouse", .. inside.Select(step => $"  step {step} id={step}1"), $"}} // {name}"];
        Asks("each side takes another one of two steps out of a transaction, into the same other one", Graph([.. Transaction("p", "a", "x"), .. Transaction("q", "y", "b")]), Graph([.. Transaction("p", "b", "x"), .. Transaction("q", "y", "a")]), "together #q1 #a1 #b1", "That step a and step b are together in sequence q with one-transaction warehouse. You do not have them together. They do not have them together. In the merged file, they would be together there", Graph([.. Transaction("p", "a", "b", "x"), .. Transaction("q", "y")]));

        // Load and check in a sequence, and clean behind it.
        string Cleanup(string undoes, string inside = "load check", string before = "", string[]? settings = null, string tail = "") =>
            Graph([.. before.Length == 0 ? [] : new[] { $"step {before} id={before}1" }, "sequence p id=p1 {", .. before.Length == 0 ? [] : new[] { $"  after {before} on=success" }, .. settings ?? [], .. inside.Split(' ').Select(name => $"  step {name} id={name}1"), "} // p", "step clean id=c1 {", "  after p on=any", .. undoes.Length == 0 ? [] : new[] { "  " + undoes }, "}", .. tail.Length == 0 ? [] : new[] { tail }]);
        foreach (var (word, does) in new[] { ("undoes", "undo"), ("restart-if-changed", "restart for") })
        {
            var says = does.Replace("undo", "undoes").Replace("restart", "restarts");
            Asks($"{word} names only a step of the container now, and the other side adds one", Cleanup($"{word} p.load", "load"), Cleanup($"{word} p", "load more"), $"{word} #c1 #more1", $"That step clean {says} step more. You do not have both. They let it {does} step more. In the merged file, step clean would not {does} step more", Cleanup($"{word} p", "load"));
            Asks($"the same with a step that was elsewhere, for {word}", Cleanup($"{word} p.load", "load", tail: "step more id=more1"), Cleanup($"{word} p", "load more"), $"{word} #c1 #more1", $"You do not let it {does} step more. They let it {does} step more", Cleanup($"{word} p", "load", tail: "step more id=more1"));
            Asks($"{word} names the container now, and the other side takes the step out", Cleanup($"{word} load", "check", "load"), Cleanup($"{word} p"), $"{word} #c1 #load1", $"In the merged file, step clean would not {does} step load", Cleanup($"{word} p.load"));
            Asks($"a new line with {word} for a container, and a step added to it", Cleanup($"{word} p", "load"), Cleanup("", "load more"), $"{word} #c1 #more1", $"You do not have both. They do not let it {does} step more. In the merged file, step clean would {does} step more", Cleanup("", "load"));
            File($"{word} names the container now, which holds the same", Cleanup($"{word} p", "load"), Cleanup($"{word} p.load", "load", tail: "step z id=z1"), Cleanup($"{word} p", "load", tail: "step z id=z1"), Cleanup($"{word} p.load", "load"));
            File($"{word} names a container, and one side takes a step out", Cleanup($"{word} p", "check", "load"), Cleanup($"{word} p", tail: "step z id=z1"), Cleanup($"{word} p", "check", "load", tail: "step z id=z1"), Cleanup($"{word} p"));
        }
        Asks("a new cleanup of a container, and a step taken out of it", Cleanup("", "check", "load"), Cleanup("undoes p"), "undoes #c1 #load1", "You do not let it undo step load. They let it undo step load. In the merged file, step clean would not undo step load", Cleanup(""));
        Asks("a new cleanup of a container, and a step added to it", Cleanup("undoes p", "load"), Graph("sequence p id=p1 {", "  step load id=load1", "  step more id=more1", "} // p"), "undoes #c1 #more1", "You do not have both. They do not have both. In the merged file, step clean would undo step more", Graph("sequence p id=p1 {", "  step load id=load1", "} // p"));
        string OnGraph(string step, string tail) => Graph("undoes load", "restart-if-changed load", "sequence p id=p1 {", "  catch {", "    undoes load", "  }", "} // p", step, tail);
        File("undoes on the graph itself and in a lane", OnGraph("step load tool=u id=load1", "step z id=z1"), OnGraph("step load tool=t id=load1", "step y id=z1"), OnGraph("step load tool=u id=load1", "step y id=z1"), OnGraph("step load tool=t id=load1", "step z id=z1"));
        File("a cleanup that one side deletes", Cleanup("undoes p").Split("step clean")[0].TrimEnd(' ') + "}\n", Cleanup("undoes p", tail: "step z id=z1"), Cleanup("undoes p").Split("step clean")[0] + "step z id=z1\n}\n", Cleanup("undoes p"));
        string Inside(string undoes, bool isInside) => Graph(["sequence p id=p1 {", "  step load id=load1", .. isInside ? new[] { "  step clean id=c1 {", "    " + undoes, "  }", "} // p" } : ["} // p", "step clean id=c1 {", "  after p on=success", "  " + undoes, "}"]]);
        File("a step that undoes the container that it stands in, and the other side takes it out", Inside("undoes p", true), Inside("undoes p.load", false), Inside("undoes p", false), Inside("undoes load", true));
        string[] kept = ["  keep-one-connection warehouse"];
        Asks("undoes names only a step because the connection is kept, which the other side takes away", Cleanup("undoes p.load", settings: kept), Cleanup("undoes p"), "undoes #c1 #check1", "In the merged file, step clean would not undo step check", Cleanup("undoes p", settings: kept));
        Asks("restart-if-changed names only a step, and the connection is kept", Cleanup("restart-if-changed p.load", "load", settings: kept), Cleanup("restart-if-changed p", "load more", settings: kept), "restart-if-changed #c1 #more1", "would not restart for step more", Cleanup("restart-if-changed p", "load", settings: kept));
        foreach (var setting in new[] { kept, ["  one-transaction warehouse"] })
            File($"undoes names only a step, in a container with {setting[0].Trim()}", Cleanup("undoes p.load", "load", settings: setting), Cleanup("undoes p", "load more", settings: setting), Cleanup("undoes p.load", "load more", settings: setting), Cleanup("undoes p", "load", settings: setting));
        File("a cleanup in the container that it undoes", Graph("sequence p id=p1 {", "  step load id=load1", "  finally {", "    step clean id=c1 {", "      undoes p", "    }", "  }", "} // p", "step z id=z1"), Graph("sequence p id=p1 {", "  step load tool=u id=load1", "  finally {", "    step clean id=c1 {", "      undoes load", "    }", "  }", "} // p"), Graph("sequence p id=p1 {", "  step load tool=u id=load1", "  finally {", "    step clean id=c1 {", "      undoes p", "    }", "  }", "} // p", "step z id=z1"), Graph("sequence p id=p1 {", "  step load id=load1", "  finally {", "    step clean id=c1 {", "      undoes load", "    }", "  }", "} // p"));

        // --- Lines ---

        const string Left = "graph g id=g1 {\n  step s id=s1 {\n  x 1\n    y 1\n  }\n}\n", Right = "graph g id=g1 {\n  step s id=s1 {\n    x 1\n    y 1\n  }\n}\n", Out = "graph g id=g1 {\n  step s id=s1 {\n x 1\n    y 1\n  }\n}\n";
        File("a setting moved left of its step", Out, Right.Replace("y 1", "y 2"), Out.Replace("y 1", "y 2"), Right);
        File("a setting moved left of its step, and nobody else changed anything", Out, Right, Out, Right);
        File("a setting as far left as its step", Left, Right.Replace("y 1", "y 2"), Left.Replace("y 1", "y 2"), Right);
        File("a setting moved back from the left", Right, Out.Replace("y 1", "y 2"), Right.Replace("y 1", "y 2"), Out);

        File("one side has CRLF now", Text.Replace("\n", "\r\n"), With(("SELECT 1", "SELECT 2")), With(("SELECT 1", "SELECT 2")).Replace("\n", "\r\n"));
        File("one side has a byte order mark now", "\uFEFF" + Text, With(("SELECT 1", "SELECT 2")), "\uFEFF" + With(("SELECT 1", "SELECT 2")));
        File("no line end at the end", With(("SELECT 1", "SELECT 2"))[..^1], With(("dbo.Shops", "dbo.Shop"))[..^1], With(("SELECT 1", "SELECT 2"), ("dbo.Shops", "dbo.Shop"))[..^1], Text[..^1]);
        File("a loose comment does not become the note of a new step", Graph([.. a, "", "// loose"]), Graph([.. a, "step n tool=t id=n1"]), Graph([.. a, "step n tool=t id=n1", "", "// loose"]), Graph(a));
        File("a setting for a step without braces, from both sides", Graph("step a id=a1 {", "  x 1", "}"), Graph("step a id=a1 {", "  y 1", "}"), Graph("step a id=a1 {", "  x 1", "  y 1", "}"), Graph("step a id=a1"));
        File("a step in a container with { } on one line", Graph("sequence p id=p1 {", "  step n id=n1", "} // p"), Graph("// note", "sequence p id=p1 { }"), Graph("// note", "sequence p id=p1 {", "  step n id=n1", "} // p"), Graph("sequence p id=p1 { }"));
        File("comments behind a line, a brace and a closing brace", Graph("sequence p id=p1 { // one", "  x 1", "} // p"), Graph("sequence p id=p1 {", "  x 1 // two", "} // the end"), Graph("sequence p id=p1 { // one", "  x 1 // two", "} // the end"), Graph("sequence p id=p1 {", "  x 1", "} // p"));
        File("a container renamed, and the closing line follows", Graph("sequence r id=p1 {", "  x 1", "} // r"), Graph("sequence p id=p1 {", "  x 2", "} // p"), Graph("sequence r id=p1 {", "  x 2", "} // r"), Graph("sequence p id=p1 {", "  x 1", "} // p"));
        File("what /- switches off", Graph([.. a, "/- step b tool=t id=b1 {", "  after a on=success", "}"]), Graph("step a tool=u id=a1 {", "}"), Graph("step a tool=u id=a1 {", "}", "/- step b tool=t id=b1 {", "  after a on=success", "}"), Graph(a));

        string[] off = ["/- step b id=b1 {", "  x 1", "}"];
        Asks("a step switched on again, and changed while it is off", Graph([.. a, "step b id=b1 {", off[1], off[2]]), Graph([.. a, off[0], "  x 2", off[2]]), "switched off #b1", "You have it switched on. They have it switched off. The merged file would have it twice", Graph([.. a, .. off]));
        File("a step switched on again", Graph([.. a, "step b id=b1 {", off[1], off[2]]), Graph(["step a tool=u id=a1 {", "}", .. off]), Graph(["step a tool=u id=a1 {", "}", "step b id=b1 {", off[1], off[2]]), Graph([.. a, .. off]));

        string Off(params string[] lines) => Graph(["step a id=a1 {", .. lines.Select(line => "  " + line), "}"]);
        Asks("a setting switched on again, and changed while it is off", Off("batch-size 1"), Off("/- batch-size 2"), "switched off #a1 batch-size", "Batch-size of step a, which /- switched off. You have batch-size 1. They have /- batch-size 2. The merged file would have it twice, switched on and switched off", Off("/- batch-size 1"));
        Asks("the same for one of several", Off("bind v 1", "/- bind w 1"), Off("/- bind v 2", "/- bind w 1"), "switched off #a1 bind v", "Bind v of step a, which /- switched off", Off("/- bind v 1", "/- bind w 1"));
        File("a setting switched on again, and another one that stays off", Off("bind v 1", "/- bind w 1"), Off("/- bind v 1", "/- bind w 2"), Off("bind v 1", "/- bind w 2"), Off("/- bind v 1", "/- bind w 1"));
        File("a setting that is there on and off already", Off("batch-size 2", "/- batch-size 1"), Off("batch-size 1", "/- batch-size 1", "x 1"), Off("batch-size 2", "/- batch-size 1", "x 1"), Off("batch-size 1", "/- batch-size 1"));

        // --- Files that cannot be merged yet ---

        Asks("text that cannot be read", With(("SELECT 1\"", "SELECT 1")), Text, "unread", "You have this in the file: Line 8");
        Asks("text that cannot be read on both sides", With(("SELECT 1\"", "SELECT 1")), With(("connection warehouse // the big one", "connection \"warehouse")), "unread", "They have this in the file: Line 13");
        Asks("text that cannot be read in all three files", With(("SELECT 1\"", "SELECT 1")), With(("connection warehouse // the big one", "connection \"warehouse")), "unread, unread origin", "The version that both began with cannot be read", "graph");
        Asks("a step without an id", Text, With(("tool=sql.query id=s1", "tool=sql.query")), "unread", "step first has no id");
        Asks("one id for two steps", Text, With(("id=s2", "id=s1")), "unread", "The id s1 is there 2 times");
        Asks("an id that looks like a key of the merge", Graph("sequence p id=p1 {", "  catch {", "  }", "}", "step a id=\"p1/catch\""), Graph("sequence p id=p1 {", "  catch {", "  }", "}"), "unread", "You have this in the file: The id p1/catch of a has a character that is no letter", Graph("sequence p id=p1 {", "  catch {", "  }", "}"));
        Asks("two statements on one line", With(("    connection warehouse\n    query \"SELECT 1\"\n", "    connection warehouse; query \"SELECT 1\"\n")), Text, "unread", "shares its line");
        Asks("a block that is switched off", With(("  step last tool=mail.send id=s6 {", "  step last tool=mail.send id=s6 /- { x 1; } {")), Text, "unread", "switched off");
    }
}
