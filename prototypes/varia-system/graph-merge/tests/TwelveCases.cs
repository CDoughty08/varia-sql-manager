namespace Varia.Proofs.GraphMerge.Tests;

/// <summary>
/// The nine cases of the task and the three for notes, on the sample graph of S0-05. Every file is written down as the lines that
/// change in it. Merged is the one right file, or null where only a person can decide. Then Question is what must be asked.
/// </summary>
sealed record Case(string Name, (string Old, string New)[] Yours, (string Old, string New)[] Theirs, (string Old, string New)[]? Merged, string? Question, string Git);

static class TwelveCases
{
    const string Asks = "asks", Right = "right", Wrong = "wrong";

    public static readonly Case[] All =
    [
        new("different settings of one step",
            [("      connection warehouse\n      target \"dbo.SalesLines\"", "      connection archive\n      target \"dbo.SalesLines\"")],
            [("      mode merge key=SalesLineId\n      batch-size from=batchSize", "      mode merge key=SalesLineId\n      batch-size 20000")],
            [("      connection warehouse\n      target \"dbo.SalesLines\"\n      mode merge key=SalesLineId\n      batch-size from=batchSize", "      connection archive\n      target \"dbo.SalesLines\"\n      mode merge key=SalesLineId\n      batch-size 20000")],
            null, Right),

        new("the same setting with two values",
            [("      mode merge key=SalesLineId\n      batch-size from=batchSize", "      mode merge key=SalesLineId\n      batch-size 7000")],
            [("      mode merge key=SalesLineId\n      batch-size from=batchSize", "      mode merge key=SalesLineId\n      batch-size 20000")],
            null,
            "Batch-size of step load. You changed it from batch-size from=batchSize to batch-size 7000. They changed it from batch-size from=batchSize to batch-size 20000.", Asks),

        new("two steps added at one place",
            [("      returns one-row\n    }\n    // Nothing else", "      returns one-row\n    }\n    step count-stock tool=sql.query id=y1a1 {\n      after mark-started on=success\n      connection warehouse\n      query \"SELECT COUNT(*) AS Rows FROM dbo.Stock\"\n    }\n    // Nothing else")],
            [("      returns one-row\n    }\n    // Nothing else", "      returns one-row\n    }\n    step count-shops tool=sql.query id=t1a1 {\n      after mark-started on=success\n      connection warehouse\n      query \"SELECT COUNT(*) AS Rows FROM dbo.Shops\"\n    }\n    // Nothing else")],
            [("      returns one-row\n    }\n    // Nothing else", "      returns one-row\n    }\n    step count-shops tool=sql.query id=t1a1 {\n      after mark-started on=success\n      connection warehouse\n      query \"SELECT COUNT(*) AS Rows FROM dbo.Shops\"\n    }\n    step count-stock tool=sql.query id=y1a1 {\n      after mark-started on=success\n      connection warehouse\n      query \"SELECT COUNT(*) AS Rows FROM dbo.Stock\"\n    }\n    // Nothing else")],
            null, Asks),

        new("a step renamed while the other person adds a wire from it",
            [("step daily-sales tool", "step sales-of-day tool"), ("after daily-sales on", "after sales-of-day on")],
            [("step weekly-sales tool=sql.query id=s6g2u {\n", "step weekly-sales tool=sql.query id=s6g2u {\n      after daily-sales on=success\n")],
            [("step daily-sales tool", "step sales-of-day tool"), ("after daily-sales on", "after sales-of-day on"), ("step weekly-sales tool=sql.query id=s6g2u {\n", "step weekly-sales tool=sql.query id=s6g2u {\n      after sales-of-day on=success\n")],
            null, Wrong),

        new("a step moved into a container while its setting changes",
            [("  step free-space tool=host.facts id=sf6d2 {\n    connection warehouse-host // the machine, not the database\n  }\n", ""), ("    after free-space on=success\n", ""),
             ("    one-transaction warehouse\n\n    step empty-staging", "    one-transaction warehouse\n\n    step free-space tool=host.facts id=sf6d2 {\n      connection warehouse-host // the machine, not the database\n    }\n    step empty-staging")],
            [("connection warehouse-host // the machine", "connection storage-host // the machine")],
            [("  step free-space tool=host.facts id=sf6d2 {\n    connection warehouse-host // the machine, not the database\n  }\n", ""), ("    after free-space on=success\n", ""),
             ("    one-transaction warehouse\n\n    step empty-staging", "    one-transaction warehouse\n\n    step free-space tool=host.facts id=sf6d2 {\n      connection storage-host // the machine, not the database\n    }\n    step empty-staging")],
            null, Asks),

        new("a step deleted while its setting changes",
            [("    step count-old tool=sql.query id=sc9v3 {\n      after mark-started on=success\n      connection warehouse\n      query \"SELECT COUNT(*) AS Rows FROM dbo.Sales\"\n      returns one-row\n    }\n", "")],
            [("query \"SELECT COUNT(*) AS Rows FROM dbo.Sales\"", "query \"SELECT COUNT(*) AS Rows FROM dbo.SalesLines\"")],
            null,
            "Step count-old. You deleted it. They changed query of step count-old.", Asks),

        new("steps wrapped while one is added between them",
            [("  step rebuild-index tool=sql.run id=s8r4h {\n    after history on=success\n    connection warehouse\n    query \"ALTER INDEX ALL ON dbo.SalesHistory REORGANIZE\"\n    time-limit \"1h\"\n  }\n  step update-stats tool=sql.run id=s9s5i {\n    after rebuild-index on=any\n    connection warehouse\n    query \"UPDATE STATISTICS dbo.SalesHistory\"\n  }\n",
              "  sequence upkeep id=y7w1 {\n    after history on=success\n    step rebuild-index tool=sql.run id=s8r4h {\n      connection warehouse\n      query \"ALTER INDEX ALL ON dbo.SalesHistory REORGANIZE\"\n      time-limit \"1h\"\n    }\n    step update-stats tool=sql.run id=s9s5i {\n      after rebuild-index on=any\n      connection warehouse\n      query \"UPDATE STATISTICS dbo.SalesHistory\"\n    }\n  } // upkeep\n"),
             ("    after update-stats on=success\n", "    after upkeep on=success\n")],
            [("  step update-stats tool=sql.run id=s9s5i {\n    after rebuild-index on=any\n", "  step check-index tool=sql.check id=t7n1 {\n    after rebuild-index on=any\n    connection warehouse\n    table \"dbo.SalesHistory\"\n  }\n  step update-stats tool=sql.run id=s9s5i {\n    after check-index on=any\n")],
            [("  step rebuild-index tool=sql.run id=s8r4h {\n    after history on=success\n    connection warehouse\n    query \"ALTER INDEX ALL ON dbo.SalesHistory REORGANIZE\"\n    time-limit \"1h\"\n  }\n  step update-stats tool=sql.run id=s9s5i {\n    after rebuild-index on=any\n    connection warehouse\n    query \"UPDATE STATISTICS dbo.SalesHistory\"\n  }\n",
              "  sequence upkeep id=y7w1 {\n    after history on=success\n    step rebuild-index tool=sql.run id=s8r4h {\n      connection warehouse\n      query \"ALTER INDEX ALL ON dbo.SalesHistory REORGANIZE\"\n      time-limit \"1h\"\n    }\n    step check-index tool=sql.check id=t7n1 {\n      after rebuild-index on=any\n      connection warehouse\n      table \"dbo.SalesHistory\"\n    }\n    step update-stats tool=sql.run id=s9s5i {\n      after check-index on=any\n      connection warehouse\n      query \"UPDATE STATISTICS dbo.SalesHistory\"\n    }\n  } // upkeep\n"),
             ("    after update-stats on=success\n", "    after upkeep on=success\n")],
            null, Asks),

        new("one input connected to two different steps",
            [("in rows from=join-names.rows", "in rows from=by-day.rows")],
            [("in rows from=join-names.rows", "in rows from=read-lines.rows")],
            null,
            "In rows of step write-history. You changed it from in rows from=join-names.rows to in rows from=by-day.rows. They changed it from in rows from=join-names.rows to in rows from=read-lines.rows.", Asks),

        new("two settings on neighbouring lines",
            [("          table \"dbo.Stock\"\n          schema", "          table \"dbo.StockNow\"\n          schema")],
            [("schema programmatic", "schema fixed")],
            [("          table \"dbo.Stock\"\n          schema programmatic", "          table \"dbo.StockNow\"\n          schema fixed")],
            null, Asks),

        new("the note, and the name of the step",
            [("    // Above 10000 the night load fills the log.\n    step load ", "    // Above 20000 the night load fills the log.\n    step load ")],
            [("    step load tool=sql.write", "    step load-lines tool=sql.write")],
            [("    // Above 10000 the night load fills the log.\n    step load ", "    // Above 20000 the night load fills the log.\n    step load-lines ")],
            null, Asks),

        new("the note, and the first setting",
            [("  // A shop without a till is left out.\n", "  // A shop without a till is left out, and so is a closed one.\n")],
            [("    title \"Which shops?\"", "    title \"Find the shops\"")],
            [("  // A shop without a till is left out.\n", "  // A shop without a till is left out, and so is a closed one.\n"), ("    title \"Which shops?\"", "    title \"Find the shops\"")],
            null, Right),

        new("the note, changed by both",
            [("  // A shop without a till is left out.\n", "  // A shop without a till is left out, and so is a closed one.\n")],
            [("  // A shop without a till is left out.\n", "  // Shops without a till come too.\n")],
            null,
            "The note of step list-shops. You changed it to // The shops that are open today. // A shop without a till is left out, and so is a closed one.. They changed it to // The shops that are open today. // Shops without a till come too..", Asks)
    ];

    static (string Yours, string Theirs, string? Merged) Files(Case one) => (Sample.With(Sample.Nightly, one.Yours), Sample.With(Sample.Nightly, one.Theirs), one.Merged == null ? null : Sample.With(Sample.Nightly, one.Merged));

    /// <summary>Right if the file is the expected one, wrong if it is another one, or if it came out although only a person can decide.</summary>
    static string Verdict(string? expected, string? text) => text == null ? Asks : text == expected ? Right : Wrong;

    public static void Run(Cases cases)
    {
        foreach (var one in All)
        {
            var (yours, theirs, merged) = Files(one);
            // Four forms of the same files: LF and CRLF, each also with a byte order mark.
            cases.Run(one.Name, () =>
            {
                foreach (var form in new Func<string, string>[] { text => text, text => text.Replace("\n", "\r\n"), text => "\uFEFF" + text, text => "\uFEFF" + text.Replace("\n", "\r\n") })
                {
                    var result = Merger.Merge(form(Sample.Nightly), form(yours), form(theirs));
                    var asked = string.Join("\n", result.Questions);
                    if (merged == null) Check.That(result.Text == null && asked == one.Question, $"It must ask\n{one.Question}\nbut it asked\n{asked}\nand gave {(result.Text == null ? "no file" : "a file")}");
                    else { Check.That(result.Text != null, $"It asked: {asked}"); Check.Same(form(merged), result.Text!, "The merged file"); }
                }
            });
            cases.Run($"{one.Name}, with the sides swapped", () =>
            {
                MergeResult result = Merger.Merge(Sample.Nightly, yours, theirs), swapped = Merger.Merge(Sample.Nightly, theirs, yours);
                Check.That(result.Text == swapped.Text && result.Questions.Select(question => question.Swapped).SequenceEqual(swapped.Questions), $"Another result: {string.Join("\n", swapped.Questions)}");
            });
            cases.Run($"{one.Name}, in Git", () =>
            {
                var (text, asks) = Git.Merge(Sample.Nightly, yours, theirs);
                var verdict = Verdict(merged, asks ? null : text);
                Check.That(verdict == one.Git, $"Git is {verdict} here, and the table says {one.Git}");
            });
        }
    }

    public static void Table()
    {
        Console.WriteLine($"{Git.Version}\n\n| Case | Git | Git, histogram | This merge |\n| --- | --- | --- | --- |");
        foreach (var one in All)
        {
            var (yours, theirs, merged) = Files(one);
            string GitSays(string? algorithm) { var (text, asks) = Git.Merge(Sample.Nightly, yours, theirs, algorithm); return Verdict(merged, asks ? null : text); }
            var result = Merger.Merge(Sample.Nightly, yours, theirs);
            Console.WriteLine($"| {one.Name} | {GitSays(null)} | {GitSays("histogram")} | {Verdict(merged, result.Text)} |{(result.Text == null ? $" {string.Join(" ", result.Questions)}" : "")}");
        }
    }
}
