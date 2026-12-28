using Varia.Proofs.GraphFiles;

namespace Varia.Proofs.GraphMerge.Tests;

/// <summary>
/// Every pair of kinds of edits, at every place of a few small graphs that together have all that a graph can have here: chains, wires for a
/// failure, containers, loops, lanes, variables, Stages, Keep going, cases, cleanup steps, and settings in a block or with an order. One edit is yours and the other one theirs. So it is known and not
/// guessed which combinations the merge was tried on. The oracle judges each file.
/// </summary>
static class PairTests
{
    static string Graph(string lines) => "graph g id=g1 {\n" + string.Concat(lines.ReplaceLineEndings("\n").Split('\n').Select(line => line.Length == 0 ? "\n" : $"  {line}\n")) + "}\n";

    static readonly (string Name, string Text)[] Graphs =
    [
        ("a chain", Graph("""
            var n value=0
            step a tool=t0 id=a1 {
              into n tag=v1
            }
            step b tool=t0 id=b1 {
              after a on=success
              bind v2 from=a.x
            }
            step c tool=t0 id=c1 {
              after a on=success
              after b on=success
              bind v3 from=n
            }
            step alarm tool=t0 id=d1 {
              after b on=failure
            }
            """)),
        ("containers", Graph("""
            sequence p id=p1 {
              step a tool=t0 id=a1 {
                bind v1 "1"
              }
              step b tool=t0 id=b1 {
                after a on=success
              }
            } // p
            for-each l in="list" id=l1 {
              after p on=success
              step c tool=t0 id=c1 {
                bind v2 from=p.a.x
              }
            } // l
            step d tool=t0 id=d1 {
              after l on=success
              bind v3 from=p.b.x
            }
            """)),
        ("lanes", Graph("""
            var n value=0
            sequence p id=p1 {
              step a tool=t0 id=a1 {
                into n tag=v1
              }
              step b tool=t0 id=b1 {
                after a on=success
              }
              catch {
                step m tool=t0 id=m1 {
                  bind v2 "1"
                }
              }
              finally {
                step u tool=t0 id=u1 {
                  bind v3 "1"
                }
              }
            } // p
            step c tool=t0 id=c1 {
              after p on=success
              bind v4 from=n
            }
            step d tool=t0 id=d1 {
              after p on=any
            }
            """)),
        ("Stages", Graph("""
            step y tool=t0 id=y1 {
              bind v1 "1"
            }
            dataflow e id=e1 {
              after y on=success
              step r tool=t0 id=r1 {
                bind v2 from=y.x
              }
              stage k id=k1 {
                in rows from=r.rows
              }
            } // e
            dataflow f id=f1 {
              step q tool=t0 id=q1 {
                bind v3 "1"
              }
              stage j id=j1 {
                in rows from=q.rows
              }
            } // f
            dataflow o id=o1 {
              step w tool=t0 id=w1 {
                in rows from=e.k.rows
              }
            } // o
            step z tool=t0 id=z1 {
              after o on=success
              after e on=success
            }
            """)),
        ("a Stage read in a loop", Graph("""
            sequence p id=p1 {
              one-transaction v1
              dataflow e id=e1 {
                step r tool=t0 id=r1 {
                  bind v2 "1"
                }
                stage k id=k1 {
                  in rows from=r.rows
                }
              } // e
            } // p
            step s tool=t0 id=s1 {
              bind v3 "1"
            }
            for-each l in="list" id=l1 {
              after s on=success
              dataflow o id=o1 {
                step w tool=t0 id=w1 {
                  in rows from=p.e.k.rows
                }
              } // o
              step x tool=t0 id=x1 {
                after o on=success
              }
            } // l
            step h tool=t0 id=h1 {
              after l on=failure
              bind v4 "1"
            }
            """)),
        ("a variable beside a Stage", Graph("""
            var n value=0
            sequence p id=p1 {
              step a tool=t0 id=a1 {
                into n tag=v1
              }
              dataflow e id=e1 {
                after a on=success
                step r tool=t0 id=r1 {
                  bind v2 "1"
                }
                stage k id=k1 {
                  in rows from=r.rows
                }
              } // e
            } // p
            step c tool=t0 id=c1 {
              after p on=success
              bind v3 from=n
            }
            step d tool=t0 id=d1 {
              after c on=success
              bind v4 from=n
            }
            """)),
        ("containers that keep going", Graph("""
            sequence p id=p1 {
              keep-going #true
              step a tool=t0 id=a1 {
                bind v1 "1"
              }
              step x tool=t0 id=x1 {
                bind v2 "1"
              }
              step b tool=t0 id=b1 {
                after x on=success
                after a on=any
              }
            } // p
            for-each l in="list" id=l1 {
              after p on=any
              keep-going #true
              sequence q id=q1 {
                step c tool=t0 id=c1 {
                  bind v3 "1"
                }
                catch {
                  step m tool=t0 id=m1 {
                    bind v4 "1"
                  }
                }
              } // q
            } // l
            """)),
        ("a comparison and a Split", Graph("""
            step k tool=t0 id=k1 {
              left v1 {
                table v2
              }
              right v3 {
                note v4
              }
              format v5 {
                column v6
                column v7
              }
            }
            dataflow f id=f1 {
              after k on=success
              step s tool=t0 id=s1 {
                output big v8
                output small v9
              }
              step w tool=t0 id=w1 {
                in rows from=s.big
              }
            } // f
            """)),
        ("a switch, and settings on two levels", Graph("""
            step a tool=t0 id=a1 {
              bind v1 "1"
            }
            sequence p id=p1 {
              after a on=success
              one-transaction v4
              time-limit v5
              switch "x" id=i1 {
                case "one" {
                  sequence r id=r1 {
                    one-transaction v6
                    step b tool=t0 id=b1 {
                      bind v2 "1"
                    }
                    catch {
                    }
                  } // r
                }
                case "two" {
                  step c tool=t0 id=c1 {
                    bind v3 "1"
                    time-limit v7
                  }
                }
              } // switch
              catch {
              }
            } // p
            step d tool=t0 id=d1 {
              after p on=success
            }
            """)),
        ("a condition and a loop on two levels", Graph("""
            if "late" id=i1 {
              sequence p id=p1 {
                one-transaction v4
                keep-one-connection v5
                step x tool=t0 id=x1 {
                  bind v1 "1"
                }
                if "late" id=i2 {
                  step a tool=t0 id=a1 {
                    bind v2 "1"
                  }
                } // if
              } // p
            } // if
            for-each l in="list" id=l1 {
              for-each k in="list" id=k1 {
                step b tool=t0 id=b1 {
                  bind v3 "1"
                }
              } // k
            } // l
            """)),
        ("two conditions beside each other", Graph("""
            var n value=0
            sequence p id=p1 {
              if "late" id=i1 {
                step a tool=t0 id=a1 {
                  into n tag=v1
                }
                step x tool=t0 id=x1 {
                  time-limit v2
                }
              } // if
              if "late" id=i2 {
                step y tool=t0 id=y1 {
                  bind v3 "1"
                }
              } // if
            } // p
            step b tool=t0 id=b1 {
              after p on=success
              bind v4 from=n
            }
            """)),
        ("two transactions beside each other", Graph("""
            sequence p id=p1 {
              one-transaction v1
              step a tool=t0 id=a1 {
                bind v2 "1"
              }
              catch {
              }
            } // p
            sequence q id=q1 {
              after p on=success
              one-transaction v3
              step b tool=t0 id=b1 {
                bind v4 "1"
              }
              catch {
              }
            } // q
            """)),
        ("two loops beside each other", Graph("""
            for-each l in="list" id=l1 {
              keep-going #true
              step a tool=t0 id=a1 {
                bind v1 "1"
              }
              step x tool=t0 id=x1 {
                bind v2 "1"
              }
            } // l
            for-each k in="list" id=k1 {
              keep-going #true
              step b tool=t0 id=b1 {
                bind v3 "1"
              }
            } // k
            """)),
        ("results of a graph and of a loop", Graph("""
            output total from=n
            output last from=p.b.x
            var n value=0
            step a tool=t0 id=a1 {
              into n tag=v1
            }
            sequence p id=p1 {
              after a on=success
              output most from=b.x
              step b tool=t0 id=b1 {
                bind v2 from=n
              }
              step c tool=t0 id=c1 {
                after b on=success
                bind v3 from=b.x
              }
            } // p
            for-each l in="list" id=l1 {
              after p on=success
              result sum from=e.x
              step d tool=t0 id=d1 {
                bind v4 "1"
              }
              step e tool=t0 id=e1 {
                after d on=success
                bind v5 from=d.x
              }
            } // l
            step f tool=t0 id=f1 {
              after l on=success
              bind v6 from=n
              bind v7 from=l.sum
            }
            """)),
        ("rows over several steps", Graph("""
            dataflow f id=f1 {
              step s tool=t0 id=s1 {
                output big v1
                output small v2
              }
              step x tool=t0 id=x1 {
                in rows from=s.big
              }
              step y tool=t0 id=y1 {
                in rows from=x.rows
              }
              step w tool=t0 id=w1 {
                in rows from=y.rows
              }
            } // f
            """)),
        ("cleanup steps that undo a container and a step", Graph("""
            step s tool=t0 id=s1 {
              bind v1 "1"
            }
            sequence p id=p1 {
              after s on=success
              retry v2
              step a tool=t0 id=a1 {
                bind v3 "1"
              }
              step b tool=t0 id=b1 {
                after a on=success
              }
            } // p
            step c tool=t0 id=c1 {
              after p on=any
              undoes p tag=v4
            }
            sequence q id=q1 {
              after p on=success
              step d tool=t0 id=d1 {
                bind v5 "1"
              }
              step e tool=t0 id=e1 {
                after d on=success
              }
              finally {
                step u tool=t0 id=u1 {
                  undoes d tag=v6
                  restart-if-changed e tag=v7
                }
              }
            } // q
            """)),
        (Rest, Graph("""
            var n value=0
            sequence p id=p1 {
              keep-going #true
              step a tool=t0 id=a1 {
                into n tag=v1
              }
              step k tool=t0 id=k1 {
                after a on=success
                left v2 {
                  table v3
                }
                right v4 {
                  note v5
                }
                format v6 {
                  column v7
                }
                time-limit v11
              }
              catch {
              }
            } // p
            step c tool=t0 id=c1 {
              after p on=any
              undoes p tag=v13
            }
            switch "x" id=i1 {
              case "one" {
                sequence r id=r1 {
                  step g tool=t0 id=h1 {
                    bind v12 "1"
                  }
                  if "late" id=i2 {
                    step b tool=t0 id=b1 {
                      bind v8 "1"
                    }
                  } // if
                } // r
              }
            } // switch
            dataflow f id=f1 {
              after p on=success
              step s tool=t0 id=s1 {
                output big v9
                output small v10
              }
              step w tool=t0 id=w1 {
                in rows from=s.big
              }
              stage j id=j1 {
                in rows from=s.big
              }
            } // f
            dataflow o id=o1 {
              step y tool=t0 id=y1 {
                in rows from=f.j.rows
              }
            } // o
            """))
    ];

    /// <summary>It has a bit of everything, so only the pairs of kinds that no graph before it has together are tried here.</summary>
    const string Rest = "all the rest";

    public static void Run(Cases cases, bool isLong) => cases.Run("every pair of kinds of edits", () =>
    {
        var table = new Dictionary<(string, string), (int Files, int Asked, int Waits, int Skipped)>();
        var kinds = new SortedDictionary<string, int>(StringComparer.Ordinal);
        List<string> failed = [];
        foreach (var (name, origin) in Graphs)
        {
            List<(string Kind, string What, string Text)> yours = Edits(origin, 1), theirs = Edits(origin, 2);
            Check.That(yours.Select(edit => edit.Kind).SequenceEqual(theirs.Select(edit => edit.Kind)), $"Not the same edits for both in {name}");
            foreach (var edit in yours) kinds[edit.Kind] = kinds.GetValueOrDefault(edit.Kind) + 1;
            // A page remembers what it has worked out, so each thread keeps its own ones.
            using var pages = new ThreadLocal<Dictionary<string, Page>>(() => []);
            Page Read(string text) => pages.Value!.TryGetValue(text, out var page) ? page : pages.Value[text] = new(text);
            var tried = name == Rest ? table.Keys.ToHashSet() : [];
            // Both do the same edits, so half of the pairs are all of them, and the merge is tried both ways round.
            Parallel.For(0, yours.Count, i =>
            {
                for (var j = i; j < theirs.Count; j++)
                {
                    var (a, b) = (yours[i], theirs[j]);
                    var key = string.CompareOrdinal(a.Kind, b.Kind) <= 0 ? (a.Kind, b.Kind) : (b.Kind, a.Kind);
                    if (tried.Contains(key)) continue;
                    string Say(string text) => $"{name}. You {a.What}. They {b.What}.\n{text}\n--- yours\n{a.Text}\n--- theirs\n{b.Text}";
                    MergeResult result = Merger.Merge(origin, a.Text, b.Text), swapped = Merger.Merge(origin, b.Text, a.Text);
                    List<string> faults = [], quiet = [];
                    if (result.Text != swapped.Text || !result.Questions.Select(question => question.Swapped).SequenceEqual(swapped.Questions)) faults.Add("The other way round it is another result");
                    else if (result.Text != null) faults = Oracle.Faults(Read(origin), Read(a.Text), Read(b.Text), new(result.Text), quiet);
                    lock (table)
                    {
                        var (files, asked, waits, skipped) = table.GetValueOrDefault(key);
                        table[key] = (files + (result.Text != null ? 1 : 0), asked + (result.Text == null ? 1 : 0), waits + (quiet.Exists(one => one.Contains("still waits")) ? 1 : 0), skipped + (quiet.Exists(one => one.Contains("does not run")) ? 1 : 0));
                        if (faults.Count > 0) failed.Add(Say($"{string.Join("\n", faults)}\n--- merged\n{result.Text}"));
                    }
                }
            });
        }
        int all = kinds.Count * (kinds.Count + 1) / 2, total = table.Values.Sum(one => one.Files + one.Asked);
        Console.WriteLine($"Pairs of edits: {kinds.Values.Sum()} edits of {kinds.Count} kinds in {Graphs.Length} graphs, {table.Count} of {all} pairs of kinds, {total} pairs of edits, {table.Values.Sum(one => one.Files)} files, {table.Values.Sum(one => one.Asked)} with questions");
        Console.WriteLine($"Files in which a step waits for more than before: {table.Values.Sum(one => one.Waits)}, and in which one is left out after a failure: {table.Values.Sum(one => one.Skipped)}");
        if (isLong)
        {
            foreach (var (kind, count) in kinds) Console.WriteLine($"{count,5} {kind}");
            foreach (var (key, one) in table.OrderBy(pair => pair.Key.Item1, StringComparer.Ordinal).ThenBy(pair => pair.Key.Item2, StringComparer.Ordinal)) Console.WriteLine($"{key.Item1} + {key.Item2}: {one.Files} files, {one.Asked} asked, {one.Waits} wait for more, {one.Skipped} left out after a failure");
        }
        Check.That(failed.Count == 0, $"{failed.Count} pairs are wrong. {string.Join("\n\n", failed.OrderBy(text => text.Length).Take(isLong ? 8 : 1))}");
        Check.That(table.Count == all, $"Pairs of kinds that were never tried: {string.Join(", ", kinds.Keys.SelectMany(one => kinds.Keys.Where(two => string.CompareOrdinal(one, two) <= 0 && !table.ContainsKey((one, two))).Select(two => $"{one} + {two}")))}");
    });

    /// <summary>One edit of each kind at each place where it can be done. What a side adds has the number of the side in its id and tag.</summary>
    static List<(string Kind, string What, string Text)> Edits(string origin, int side)
    {
        var all = new List<(string, string, string)>();
        var seen = new HashSet<string> { origin };
        var before = new GraphFile(KdlReader.Read(origin));
        var known = before.Problems.Select(problem => problem.Key).ToHashSet();
        Page page = new(origin);
        var items = before.Items.Where(item => !item.IsRoot).ToList();
        var lines = origin.Split('\n');
        var tag = $"v{side}000";

        foreach (var use in before.Uses.Where(use => use.IsWire))
        {
            var (from, to) = (use.Target!.Item!, use.Owner);
            Do("cut a wire", $"cut the wire from {from.Name} to {to.Name}", editor => editor.Disconnect(from.Id!, to.Id!));
            if (use.IsOrderWire && use.Target.Item!.Parent == to.Parent)
                Do("put a step between", $"put a step between {from.Name} and {to.Name}", editor =>
                {
                    var added = editor.Add(new GraphSpot(to.Parent!.Id!, null, from.Id), new NewItem("step", $"m{side}", [], [])).NewId!;
                    editor.Disconnect(from.Id!, to.Id!);
                    editor.Connect(from.Id!, added);
                    editor.Connect(added, to.Id!);
                });
        }
        for (var i = 0; i < lines.Length; i++)
        {
            var (line, at) = (lines[i], i);
            if (line.TrimStart().StartsWith("after ", StringComparison.Ordinal)) foreach (var how in new[] { "success", "failure", "any" }) Line("change a condition", at, $"{line[..line.IndexOf("on=", StringComparison.Ordinal)]}on={how}");
            if (line.TrimStart().Split(' ')[0] is "bind" or "into" or "undoes" or "one-transaction" or "keep-one-connection" or "time-limit" or "table" or "column") Line("take a setting away", at, null);
            var (margin, word) = (line[..(line.Length - line.TrimStart().Length)], line.TrimStart().Split(' ')[0]);
            // Each side takes another source, so that both together would be two.
            if (word == "table") Line("take another source", at, $"{margin}{(side == 1 ? "query" : "procedure")} {tag}");
            if (word is "left" or "right" && lines[at + 1].Contains("note", StringComparison.Ordinal)) Line("add a source", at, $"{line}\n{margin}  {(side == 1 ? "query" : "procedure")} {tag}");
            if (word is "column" or "output")
                foreach (var added in new[] { $"{margin}{word} {(word == "output" ? $"o{side} " : "")}{tag}" })
                {
                    Line($"add an {word}".Replace("an column", "a column"), at, $"{added}\n{line}");
                    Line($"add an {word}".Replace("an column", "a column"), at, $"{line}\n{added}");
                }
            if (word == "output" && line.TrimStart().Split(' ')[1] is var output)
            {
                if (!origin.Contains($"from=s.{output}\n", StringComparison.Ordinal)) Line("take an output away", at, null);
                var end = Array.FindIndex(lines, at, one => one.TrimStart().StartsWith("} // ", StringComparison.Ordinal));
                Line("read an output", end, $"    step y{side} tool=t0 id=s{side}y {{\n      in rows from=s.{output}\n    }}\n{lines[end]}");
            }
            if (word == "case")
            {
                var end = Array.IndexOf(lines, margin + "}", at);
                var added = $"{margin}case \"new {side}\" {{\n{margin}  step e{side} tool=t0 id=s{side}e {{\n{margin}    bind {tag} \"1\"\n{margin}  }}\n{margin}}}";
                Line("add a case", at, $"{added}\n{line}");
                Line("add a case", end, $"{lines[end]}\n{added}");
                Do("take a case away", $"take the case in line {at + 1} away", null, _ => string.Join('\n', lines.Where((_, i) => i < at || i > end)));
            }
            if (word == "catch" && lines[at + 1] == margin + "}") Do("take a catch away", $"take the catch in line {at + 1} away", null, _ => string.Join('\n', lines.Where((_, i) => i < at || i > at + 1)));
            if (word == "keep-going") Line("take Keep going away", at, null);
            // What works on a step also does so from the container around it.
            if (word is "one-transaction" or "keep-one-connection" or "time-limit" or "keep-going" or "if" or "for-each" && Outer(at) is var outer && outer > 0)
            {
                if (word is not ("if" or "for-each")) Do("move a setting outward", $"move line {at + 1} to line {outer + 1}", null, _ => string.Join('\n', lines.SelectMany((one, i) => i == at ? [] : i == outer ? new[] { one, $"{lines[outer][..(lines[outer].Length - lines[outer].TrimStart().Length)]}  {line.TrimStart()}" } : [one])));
                else if (lines[outer].TrimStart().StartsWith("sequence ", StringComparison.Ordinal))
                {
                    // The container around it gets its words, and it goes.
                    string id = line[line.IndexOf(" id=", StringComparison.Ordinal)..].Trim(' ', '{')[3..], space = lines[outer][..(lines[outer].Length - lines[outer].TrimStart().Length)];
                    var own = lines[outer][lines[outer].IndexOf(" id=", StringComparison.Ordinal)..];
                    var name = lines[outer].TrimStart().Split(' ')[1];
                    Do("move a condition or loop outward", $"move line {at + 1} to line {outer + 1}", editor => editor.Unwrap(id), text => text.Replace($"{lines[outer]}\n", $"{space}{line.TrimStart()[..line.TrimStart().IndexOf(" id=", StringComparison.Ordinal)]}{own}\n").Replace($"\n{space}}} // {name}\n", $"\n{space}}} // {(word == "if" ? word : line.TrimStart().Split(' ')[1])}\n"));
                }
            }
            if (word == "into") foreach (var to in items.Where(item => item.Word == "step" && item.Parent!.Word != "dataflow" && !item.Settings.Exists(node => node.Name == "into")))
            {
                var there = Array.FindIndex(lines, one => one.EndsWith($" id={to.Id} {{", StringComparison.Ordinal));
                if (there >= 0) Do("fill a variable in another step", $"let {to.Name} fill what line {at + 1} fills", null, _ => string.Join('\n', lines.SelectMany((one, i) => i == at ? [] : i == there ? new[] { one, $"{one[..(one.Length - one.TrimStart().Length)]}  into n tag={tag}" } : [one])));
            }
            if (word is "one-transaction" or "keep-one-connection" or "time-limit") Line("change what a container does", at, $"{line} \"{side}\"");
            if (word is "if" or "switch" or "for-each")
            {
                var quote = line.IndexOf('"', StringComparison.Ordinal);
                Line("change what a container does", at, line.Insert(quote + 1, $"other{side}"));
                var end = Array.FindIndex(lines, at, one => one == margin + "}" || one.StartsWith(margin + "} ", StringComparison.Ordinal));
                if (word != "switch") Line("make a sequence of a container", at, $"{margin}sequence s{side}{line[line.IndexOf(" id=", StringComparison.Ordinal)..]}", end, $"{margin}}} // s{side}");
            }
            if (word is "graph" or "sequence" or "for-each" && !lines.Skip(at + 1).TakeWhile(one => one != margin + "}" && !one.StartsWith(margin + "} ", StringComparison.Ordinal)).Any(one => one.StartsWith(margin + "  keep-going", StringComparison.Ordinal))) Line("let a container keep going", at, $"{line}\n{margin}  keep-going #true");
            if (line.Contains("tool=t0", StringComparison.Ordinal)) Line("change a tool", at, line.Replace("t0", $"t{side}"));
            if (line.TrimStart().StartsWith("sequence ", StringComparison.Ordinal))
            {
                var (space, id) = (line[..line.IndexOf('s')], line[line.IndexOf(" id=", StringComparison.Ordinal)..]);
                var end = Array.IndexOf(lines, $"{space}}} // {line.Split("sequence ")[1].Split(' ')[0]}");
                Line("make a loop of a container", at, line.Replace("sequence", "for-each").Replace(" id=", " in=\"list\" id="));
                Line("make an if of a container", at, $"{space}if \"list\"{id}", end, $"{space}}} // if");
                if (!lines.Skip(at).Take(end - at).Any(one => one.StartsWith($"{space}  one-transaction", StringComparison.Ordinal))) Line("make a transaction of a container", at, $"{line}\n{space}  one-transaction {tag}");
            }
        }
        foreach (var item in items)
        {
            var name = $"{item.Word} {item.Name}";
            var (beside, isInFlow) = (item.Parent!, item.Parent!.Word == "dataflow");
            Do("delete", $"delete {name}", editor => editor.Delete(item.Id!));
            Do("rename", $"rename {name}", editor => editor.Rename(item.Id!, $"z{side}"));
            Do("change a note", $"write a note on {name}", editor => editor.SetNote(new GraphAddress(item.Id!), $"note {side}"));
            foreach (var box in before.Items.Where(box => box.HoldsItems && box != beside && box.Word != "switch")) Do("move", $"move {name} into {box.Word} {box.Name}", editor => editor.Move(item.Id!, new GraphSpot(box.Id!)));
            if (item.IsContainer && item.Word != "dataflow") Do("unwrap", $"unwrap {name}", editor => editor.Unwrap(item.Id!));
            if (item.IsContainer) foreach (var lane in new[] { "catch", "finally" }.Where(lane => !item.Items.Exists(one => one.Word == lane))) Lane(item, lane);
            if (item.Word == "step") foreach (var read in Readable(item)) Set("read a value", item, $"bind {tag} from={read}");
            if (item.Word == "step" && !isInFlow && before.Root.Settings.Exists(node => node.Name == "var"))
            {
                Set("read a variable", item, $"bind {tag} from=n");
                if (!item.Settings.Exists(node => node.Name == "into")) Set("fill a variable", item, $"into n tag={tag}");
            }
            if (isInFlow) continue;
            foreach (var other in beside.Items.Where(other => !other.IsLane && other != item && !before.Uses.Any(use => use.IsWire && use.Owner == item && use.Target?.Item == other)))
                foreach (var how in new[] { "success", "failure" }) Do("add a wire", $"let {name} wait for {other.Name} on {how}", editor => editor.Connect(other.Id!, item.Id!, how));
            Do("add a step behind", $"add a step behind {name}", editor => editor.Connect(item.Id!, editor.Add(new GraphSpot(before.Items.First(box => box.Contains(item) && box.Items.SelectMany(one => one.IsLane ? one.Items : [one]).Contains(item)).Id!, beside.IsLane ? beside.Word : null), new NewItem("step", $"n{side}", [], [])).NewId!));
            foreach (var word in new[] { "sequence", "for-each" })
                foreach (var with in beside.Items.Where(other => other == item || !other.IsLane && before.Uses.Any(use => use.IsOrderWire && use.Owner == other && use.Target?.Item == item)))
                    Do(word == "sequence" ? "wrap" : "wrap in a loop", $"wrap {(with == item ? "" : with.Name + " and ")}{name} in a {word}", editor => editor.Wrap(with == item ? [item.Id!] : [item.Id!, with.Id!], new NewItem(word, $"w{side}", [], [])), text => text.Replace($"for-each w{side} id", $"for-each w{side} in=\"list\" id"));
        }
        // A cleanup step names a container or only a step of it, or begins to undo something that it waits for.
        foreach (var use in page.Values.Values.SelectMany(uses => uses).Where(use => use.Kind == "naming" && use.Means.Split(' ') is [_, "step", ..]))
        {
            var target = before.Item(use.Means.Split(' ')[0]);
            foreach (var path in target.Items.Where(item => !item.IsLane && item.Name != null).Select(item => $"{use.Path}.{item.Name}").Concat(target.Parent is { IsRoot: false, Name: { } around } ? [around] : []))
                if (page.Means(use.Block, path, use.Kind).Length > 0) Line("undo more or less", use.Block.Number, lines[use.Block.Number].Replace($" {use.Path} ", $" {path} "));
        }
        foreach (var item in items.Where(item => item.Word == "step" && item.Parent!.Word != "dataflow" && !item.Settings.Exists(node => node.Name == "undoes")))
            foreach (var first in item.Parent!.Items.Where(first => first.Name != null && first != item && page.Waits(page.Items[item.Id!], first.Id!) > 0))
                foreach (var path in first.Items.Where(inner => !inner.IsLane && inner.Name != null).Select(inner => $"{first.Name}.{inner.Name}").Prepend(first.Name!)) Set("undo something", item, $"undoes {path} tag={tag}");
        // What a graph or a container hands out, from each step in it and from a variable.
        foreach (var box in before.Items.Where(box => box.IsRoot || box.Word is "sequence" or "for-each"))
        {
            var at = Array.FindIndex(lines, line => line.EndsWith($" id={box.Id} {{", StringComparison.Ordinal));
            var word = box.Word == "for-each" ? "result" : "output";
            foreach (var step in box.WithAllInside.Where(item => item.Word == "step" && item.Parent!.Word != "dataflow" && Up(item).TakeWhile(one => one != box).All(one => !one.IsLane && one.Name != null))) Hand(string.Join('.', Up(step).TakeWhile(one => one != box).Reverse().Select(one => one.Name)) + ".x");
            if (before.Root.Settings.Exists(node => node.Name == "var")) Hand("n");
            void Hand(string from) => Line("read a value at the end of a container", at, $"{lines[at]}\n{lines[at][..(lines[at].Length - lines[at].TrimStart().Length)]}  {word} r{side} from={from}");
        }
        // A line reads what stands one step further back, or lies behind the variable that it reads.
        foreach (var (line, i) in lines.Select((line, i) => (line, i)).Where(one => one.line.Contains(" from=", StringComparison.Ordinal)))
        {
            var use = page.Reads.FirstOrDefault(use => use.Block.Number == i);
            if (use?.Means.Split(' ') is not [var id, var kind and ("step" or "var"), ..]) continue;
            foreach (var back in kind == "step" ? page.Reads.Where(one => one.Block.Owner.Id == id && one.Block != use.Block).Select(one => one.Path) : before.Items.Where(item => item.Settings.Exists(node => node.Name == "into")).Select(item => string.Join('.', Up(item).TakeWhile(one => !one.Contains(before.Item(use.Block.Owner.Id!))).Reverse().Select(one => one.Name)) + ".x"))
                Line("read the same value over another name", i, line.Replace($"from={use.Path}", $"from={back}"));
        }
        foreach (var (line, i) in lines.Select((line, i) => (line, i)).Where(one => one.line.Contains("in rows from=s.big", StringComparison.Ordinal))) Line("read other rows", i, line.Replace("s.big", "s.small"));
        foreach (var stage in items.Where(item => item.Word == "stage"))
        {
            var path = string.Join('.', Up(stage).Reverse().Select(item => item.Name));
            Do("read a Stage", $"read {path} in a new Data Flow", null, _ => string.Join('\n', lines[..^2]) + $"\n  dataflow x{side} id=s{side}x {{\n    step y{side} tool=t0 id=s{side}y {{\n      in rows from={path}.rows\n    }}\n  }} // x{side}\n}}\n");
            foreach (var use in before.Uses.Where(use => use.IsRowWire && use.Target?.Item is { Word: "stage" } read && read != stage))
                Do("read a Stage", $"read {path} in {use.Owner.Name}", null, text => text.Replace($"from={use.Entry.Value.Text}", $"from={path}.rows"));
        }
        return all;

        static IEnumerable<GraphItem> Up(GraphItem item) { for (var at = item; !at.IsRoot; at = at.Parent!) yield return at; }

        // Every step whose value can be read there, because the reader runs only after its success.
        IEnumerable<string> Readable(GraphItem reader) => items.Where(from => from.Word == "step" && from != reader && Up(from).All(at => !at.IsLane) && from.Parent!.Word != "dataflow" && page.Waits(page.Items[reader.Id!], from.Id!) == 2)
            .Select(from => string.Join('.', Up(from).TakeWhile(at => !at.Contains(reader)).Reverse().Select(at => at.Name).Append("x")));

        // The line of the container around what the line stands in, or around the line itself if it begins a container. -1 if there is none.
        int Outer(int at)
        {
            int Around(int line) { while (line > 0) { var space = lines[line].Length - lines[line].TrimStart().Length; do line--; while (line > 0 && (lines[line].Length - lines[line].TrimStart().Length >= space || !lines[line].EndsWith('{'))); if (lines[line].Contains(" id=", StringComparison.Ordinal)) return line; } return -1; }
            return lines[at].Contains(" id=", StringComparison.Ordinal) ? Around(at) : Around(Math.Max(0, Around(at)));
        }

        void Set(string kind, GraphItem item, string setting)
        {
            var at = Array.FindIndex(lines, line => line.EndsWith($" id={item.Id} {{", StringComparison.Ordinal));
            var close = Array.FindIndex(lines, at, line => line == lines[at][..(lines[at].Length - lines[at].TrimStart().Length)] + "}");
            Line(kind, close, $"  {lines[close].Replace("}", setting)}\n{lines[close]}");
        }

        void Lane(GraphItem box, string word)
        {
            var at = Array.FindIndex(lines, line => line.EndsWith($" id={box.Id} {{", StringComparison.Ordinal));
            var space = lines[at][..(lines[at].Length - lines[at].TrimStart().Length)];
            var close = Array.FindIndex(lines, at, line => line.StartsWith(space + "}", StringComparison.Ordinal));
            Line($"add a {word}", close, $"{space}  {word} {{\n{space}    step l{side} tool=t0 id=s{side}l {{\n{space}      bind {tag} \"1\"\n{space}    }}\n{space}  }}\n{lines[close]}");
        }

        void Line(string kind, int at, string? text, int also = -1, string? second = null) => Do(kind, $"{kind} in line {at + 1}: {text?.Trim()}", null, _ => string.Join('\n', lines.Select((line, i) => i == at ? text : i == also ? second : line).Where(line => line != null)));

        void Do(string kind, string what, Action<GraphEditor>? edit, Func<string, string>? then = null)
        {
            var ids = 0;
            var editor = new GraphEditor(KdlText.Encode(origin), () => $"s{side}{(char)('a' + ids++)}");
            try { edit?.Invoke(editor); } catch (GraphEditException) { return; }
            var text = then?.Invoke(editor.Text) ?? editor.Text;
            // What the reader finds a new fault in, or what could never run, is no version of a person who tried it.
            var after = new GraphFile(KdlReader.Read(text));
            if (after.Problems.Any(problem => !known.Contains(problem.Key)) || new Page(text).HasCircle || !seen.Add(text)) return;
            all.Add((kind, what, text));
        }
    }
}
