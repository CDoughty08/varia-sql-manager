using System.Diagnostics;
using System.Globalization;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.SqlClient;
using Varia.Backend.Actions;
using Varia.Backend.Activity;
using Varia.Backend.Explorer;
using Varia.Backend.Live;
using Varia.Backend.Protocol;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>Offline checks for QOL-17 (Deadlock Graph Viewer): XXE rejection, ring_buffer 4 MB truncation
/// salvage &amp; error 9400 fallback, Azure SQL DB (EngineEdition 5) gate, newest-first bounded latest .xel rollover read,
/// shared-offset hash disambiguation (H1), schema-bounded numeric parsing (H4), linear ReDoS-safe salvage &amp; depth/element
/// guards (M1), xml_report-only + multi-chunk CDATA extraction (M2), SqlException/disconnect cache guards (M3),
/// materialized local <c>@doc xml</c> shredding + canonical deduplication + bounded .xel time-budget fallback, and
/// SqlService dispatch wiring.</summary>
internal static class DeadlockChecks
{
    public const string Argument = "--deadlock-checks";

    private const string ComplexDeadlockXml = """
        <deadlock-list>
          <deadlock victim="process101">
            <victim-list>
              <victimProcess id="process101" />
              <victimProcess id="process103" />
            </victim-list>
            <process-list>
              <process id="process101" taskpriority="0" logused="4096" waitresource="KEY: 7:72057594043105280 (a1b2c3d4)" waittime="1420" ownerId="8801" transactionname="user_transaction" lasttranstarted="2026-12-13T10:15:01.100" XDES="0x1234" lockMode="U" status="suspended" spid="54" sbid="0" ecid="0" priority="0" trancount="2" lastbatchstarted="2026-12-13T10:15:01.120" lastbatchcompleted="2026-12-13T10:15:01.100" clientapp="OrderService" hostname="APP-WEST-01" hostpid="4210" loginname="app_orders" isolationlevel="read committed (2)" currentdb="7" currentdbname="SalesDb">
                <executionStack>
                  <frame procname="SalesDb.dbo.usp_UpdateOrder" line="42" stmtstart="812" stmtend="1200" sqlhandle="0x03000700aabbcc">UPDATE dbo.Inventory SET Qty = Qty - 1 WHERE SkuId = @SkuId;</frame>
                  <frame procname="adhoc" line="1" stmtstart="0" stmtend="120">EXEC dbo.usp_UpdateOrder @OrderId = 9001;</frame>
                </executionStack>
                <inputbuf>EXEC dbo.usp_UpdateOrder @OrderId = 9001;</inputbuf>
              </process>
              <process id="process102" taskpriority="0" logused="8192" waitresource="KEY: 7:72057594043170816 (e5f60708)" waittime="1180" ownerId="8802" transactionname="nightly_reconcile" lasttranstarted="2026-12-13T10:15:00.800" lockMode="X" status="suspended" spid="61" ecid="0" priority="0" trancount="1" clientapp="ReconcileJob" hostname="BATCH-02" hostpid="8812" loginname="svc_batch" isolationlevel="serializable (4)" currentdb="7" currentdbname="SalesDb">
                <executionStack>
                  <frame procname="SalesDb.dbo.usp_ReconcileOrders" line="19">UPDATE dbo.Orders SET Status = 'Settled' WHERE OrderId = @Id;</frame>
                </executionStack>
                <inputbuf>EXEC dbo.usp_ReconcileOrders @BatchId = 44;</inputbuf>
              </process>
              <process id="process103" taskpriority="0" logused="512" waitresource="OBJECT: 7:1993058136:0" waittime="950" transactionname="report_tx" lockMode="S" status="suspended" spid="72" ecid="0" priority="-5" trancount="1" clientapp="Reporting" hostname="BI-01" loginname="bi_reader" isolationlevel="repeatable read (3)" currentdb="7" currentdbname="SalesDb">
                <executionStack>
                  <frame procname="adhoc" line="1">SELECT COUNT(*) FROM dbo.Orders WITH (HOLDLOCK);</frame>
                </executionStack>
                <inputbuf>SELECT COUNT(*) FROM dbo.Orders WITH (HOLDLOCK);</inputbuf>
              </process>
            </process-list>
            <resource-list>
              <keylock hobtid="72057594043105280" dbid="7" objectname="SalesDb.dbo.Inventory" indexname="PK_Inventory" id="lock1" mode="X" associatedObjectId="72057594043105280">
                <owner-list>
                  <owner id="process102" mode="X" />
                </owner-list>
                <waiter-list>
                  <waiter id="process101" mode="U" requestType="wait" />
                </waiter-list>
              </keylock>
              <keylock hobtid="72057594043170816" dbid="7" objectname="SalesDb.dbo.Orders" indexname="PK_Orders" id="lock2" mode="X" associatedObjectId="72057594043170816">
                <owner-list>
                  <owner id="process101" mode="X" />
                </owner-list>
                <waiter-list>
                  <waiter id="process102" mode="X" requestType="convert" />
                </waiter-list>
              </keylock>
              <objectlock lockPartition="0" objid="1993058136" subresource="FULL" dbid="7" objectname="SalesDb.dbo.Orders" id="lock3" mode="IX">
                <owner-list>
                  <owner id="process102" mode="IX" />
                </owner-list>
                <waiter-list>
                  <waiter id="process103" mode="S" requestType="wait" />
                </waiter-list>
              </objectlock>
              <exchangeEvent id="Pipe1" WaitType="e_waitPipeGetRow" nodeId="4">
                <owner-list>
                  <owner id="process102" />
                </owner-list>
                <waiter-list>
                  <waiter id="process103" />
                </waiter-list>
              </exchangeEvent>
            </resource-list>
          </deadlock>
        </deadlock-list>
        """;

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        SqlTemplateLintChecks(check);
        XmlParserAndXxeChecks(check);
        await ReaderEditionAndFallbackChecksAsync(check).ConfigureAwait(false);
        ServiceWiringChecks(check, json);
    }

    private static void SqlTemplateLintChecks(Action<bool, string> check)
    {
        check(DeadlockSql.All.Count == 5
            && DeadlockSql.All.All(stmt => DeadlockSql.Lint(stmt).Count == 0),
            "all five DeadlockSql templates pass strict read-only, MAXDOP 1, LOCK_TIMEOUT, and TRY_CAST lint");

        // Materialized @doc xml local variable before .nodes() shredding, output_truncated detection, newest-first XelFileList, and TOP (16) XelFileSingle
        check(DeadlockSql.RingBuffer.Text.Contains("DECLARE @raw nvarchar(max), @doc xml", StringComparison.Ordinal)
            && DeadlockSql.RingBuffer.Text.Contains("SET @doc = TRY_CAST(@raw AS xml);", StringComparison.Ordinal)
            && DeadlockSql.RingBuffer.Text.Contains("OUTER APPLY @doc.nodes('/RingBufferTarget/event[@name=\"xml_deadlock_report\"]') AS e(node)", StringComparison.Ordinal)
            && DeadlockSql.RingBuffer.Text.Contains("WHERE @found = 1", StringComparison.Ordinal)
            && DeadlockSql.RingBuffer.Text.Contains("LEFT(CONVERT(nvarchar(max), e.node.query('.')), @max_chars) AS event_xml", StringComparison.Ordinal)
            && DeadlockSql.RingBuffer.Text.Contains("ORDER BY e.node.value('(@timestamp)[1]', 'nvarchar(64)') DESC", StringComparison.Ordinal)
            && DeadlockSql.RingBuffer.Text.Contains("SET @raw = CASE WHEN @doc IS NULL THEN LEFT(@raw, @max_chars) END;", StringComparison.Ordinal)
            && DeadlockSql.RingBuffer.Text.Contains("SET @output_truncated = CONVERT(bit, ISNULL(@doc.value('(/RingBufferTarget/@truncated)[1]', 'int'), 0));", StringComparison.Ordinal)
            && DeadlockSql.RingBuffer.Columns.SequenceEqual(["event_xml", "was_truncated", "raw_target_data", "output_truncated"])
            && DeadlockSql.XelFileList.Text.Contains("ORDER BY f.file_offset DESC", StringComparison.Ordinal)
            && DeadlockSql.XelFileSingle.Text.Contains("SELECT TOP (16)", StringComparison.Ordinal),
            "DeadlockSql materializes @doc xml once before .nodes() shredding, detects output_truncated, orders XelFileList newest-first, and caps XelFileSingle at TOP (16)");

        // Negative lint checks
        var badRawCast = DeadlockSql.RingBuffer with { Text = DeadlockSql.RingBuffer.Text.Replace("TRY_CAST(@raw AS xml)", "CAST(@raw AS xml)", StringComparison.Ordinal) };
        var badInlineApplyCast = DeadlockSql.RingBuffer with
        {
            Text = DeadlockSql.Prologue
                + "SELECT TOP (@row_cap) LEFT(CONVERT(nvarchar(max), e.node.query('.')), @max_chars) AS event_xml\n"
                + "FROM sys.dm_xe_sessions AS s\n"
                + "JOIN sys.dm_xe_session_targets AS t ON t.event_session_address = s.address\n"
                + "CROSS APPLY (VALUES (TRY_CAST(t.target_data AS xml))) AS x(doc)\n"
                + "OUTER APPLY x.doc.nodes('/RingBufferTarget/event[@name=\"xml_deadlock_report\"]') AS e(node)\n"
                + "OPTION (MAXDOP 1);"
        };
        var badInlineCastNodes = DeadlockSql.RingBuffer with
        {
            Text = DeadlockSql.Prologue
                + "DECLARE @raw nvarchar(max);\n"
                + "SELECT TOP (@row_cap) LEFT(CONVERT(nvarchar(max), e.node.query('.')), @max_chars) AS event_xml\n"
                + "FROM (VALUES (1)) AS v(one)\n"
                + "OUTER APPLY (TRY_CAST(@raw AS xml)).nodes('/RingBufferTarget/event[@name=\"xml_deadlock_report\"]') AS e(node)\n"
                + "OPTION (MAXDOP 1);"
        };
        var badWildcard = DeadlockSql.XelFileList with { Text = DeadlockSql.XelFileList.Text.Replace("@xel_file", "N'system_health*.xel'", StringComparison.Ordinal) };
        var badNoMaxdop = DeadlockSql.XelFileList with { Text = DeadlockSql.XelFileList.Text.Replace("OPTION (MAXDOP 1);", ";", StringComparison.Ordinal) };
        var badDml = DeadlockSql.EventFileTarget with { Text = DeadlockSql.EventFileTarget.Text + "\n-- DROP TABLE x\nDROP TABLE x;" };
        var bad2017Col = DeadlockSql.XelFileList with { Text = DeadlockSql.XelFileList.Text.Replace("f.file_offset", "f.timestamp_utc", StringComparison.Ordinal) };

        check(DeadlockSql.Lint(badRawCast).Any(p => p.Contains("TRY_CAST", StringComparison.Ordinal))
            && DeadlockSql.Lint(badInlineApplyCast).Any(p => p.Contains(".nodes()", StringComparison.Ordinal))
            && DeadlockSql.Lint(badInlineCastNodes).Any(p => p.Contains(".nodes()", StringComparison.Ordinal))
            && DeadlockSql.Lint(badWildcard).Any(p => p.Contains("*.xel", StringComparison.Ordinal))
            && DeadlockSql.Lint(badNoMaxdop).Any(p => p.Contains("MAXDOP 1", StringComparison.Ordinal))
            && DeadlockSql.Lint(badDml).Any(p => p.Contains("DML/DDL", StringComparison.Ordinal))
            && DeadlockSql.Lint(bad2017Col).Any(p => p.Contains("timestamp_utc", StringComparison.Ordinal)),
            "DeadlockSql.Lint rejects raw CAST AS xml, inline TRY_CAST + .nodes(), wildcard *.xel scans, missing MAXDOP 1, DML/DDL, and SQL 2017+ timestamp_utc");
    }

    private static void XmlParserAndXxeChecks(Action<bool, string> check)
    {
        var graph = DeadlockXmlParser.ParseGraph(ComplexDeadlockXml);
        check(graph.VictimIds.Count == 2
            && graph.VictimIds.Contains("process101")
            && graph.VictimIds.Contains("process103")
            && graph.Processes.Count == 3
            && graph.Processes.Count(p => p.IsVictim) == 2
            && graph.Processes.Single(p => p.Id == "process101") is
            {
                Spid: 54,
                LoginName: "app_orders",
                HostName: "APP-WEST-01",
                ClientApp: "OrderService",
                WaitTimeMs: 1420,
                TransactionName: "user_transaction",
                IsolationLevel: "read committed (2)",
                CurrentDbName: "SalesDb",
                InputBuffer: "EXEC dbo.usp_UpdateOrder @OrderId = 9001;",
                Frames.Count: 2
            }
            && graph.Resources.Count == 4
            && graph.Resources[0] is { Kind: "keylock", ObjectName: "SalesDb.dbo.Inventory", IndexName: "PK_Inventory" }
            && graph.Resources[2] is { Kind: "objectlock", Subresource: "FULL" }
            && graph.Resources[3] is { Kind: "exchangelock" }
            && graph.Edges.Count == 8
            && graph.Edges.Count(e => e.Kind == "owner") == 4
            && graph.Edges.Count(e => e.Kind == "waiter") == 4,
            "DeadlockXmlParser parses multi-victim, multi-process, multi-resource deadlock XML with stacks, input buffers, and owner/waiter edges");

        // XXE & DTD rejection
        var xxePayloads = new[]
        {
            """<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><deadlock><process-list><process id="p1"><inputbuf>&xxe;</inputbuf></process></process-list></deadlock>""",
            """<?xml version="1.0"?><!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]><deadlock/>""",
            """<!ENTITY ext SYSTEM "http://127.0.0.1/ssrf"><deadlock/>"""
        };
        var allRejected = true;
        foreach (var payload in xxePayloads)
        {
            try
            {
                DeadlockXmlParser.ParseGraph(payload);
                allRejected = false;
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                // Expected XXE refusal.
            }
        }
        check(allRejected
            && DeadlockXmlParser.ExtractEventFilePath("""<!DOCTYPE x><EventFileTarget><File name="C:\a.xel"/></EventFileTarget>""") is null
            && DeadlockXmlParser.SalvageRingBufferEvents("""<!DOCTYPE x><RingBufferTarget/>""", 10).Count == 0
            && DeadlockXmlParser.ExtractDeadlockFromEventXml("""<!DOCTYPE x><event name="xml_deadlock_report"/>""") is null,
            "DeadlockXmlParser prohibits DOCTYPE and ENTITY declarations across every XML entry point (XXE hardened)");

        // Wildcard rejection in event_file target extraction
        check(DeadlockXmlParser.ExtractEventFilePath("""<EventFileTarget truncated="0"><File name="C:\Logs\system_health_0_133700000.xel"/></EventFileTarget>""") == @"C:\Logs\system_health_0_133700000.xel"
            && DeadlockXmlParser.ExtractEventFilePath("""<EventFileTarget><File name="C:\Logs\system_health*.xel"/></EventFileTarget>""") is null,
            "ExtractEventFilePath returns exact single rollover .xel path and rejects wildcards");

        // Depth & oversize caps (including inside nested process-list/inputbuf and ring_buffer cap: M1)
        var deepXml = string.Concat(Enumerable.Repeat("<a>", 140)) + "<deadlock/>" + string.Concat(Enumerable.Repeat("</a>", 140));
        var deepInsideProcess = "<deadlock><process-list><process id=\"p1\"><inputbuf>" + string.Concat(Enumerable.Repeat("<a>", 130)) + "x" + string.Concat(Enumerable.Repeat("</a>", 130)) + "</inputbuf></process></process-list></deadlock>";
        var rejectedDeep = false;
        try { DeadlockXmlParser.ParseGraph(deepXml); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { rejectedDeep = true; }
        var rejectedNestedDeep = false;
        try { DeadlockXmlParser.ParseGraph(deepInsideProcess); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { rejectedNestedDeep = true; }
        var rejectedHuge = false;
        try { DeadlockXmlParser.ParseGraph(new string('a', DeadlockXmlParser.MaxXmlChars + 1)); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { rejectedHuge = true; }
        var rejectedHugeRing = DeadlockXmlParser.SalvageRingBufferEvents(new string('a', DeadlockXmlParser.MaxXmlChars + 1), 10);
        check(rejectedDeep && rejectedNestedDeep && rejectedHuge && rejectedHugeRing.Count == 0,
            "DeadlockXmlParser rejects excessive nesting depth (outer & nested) and > 4 MiB payloads (M1)");

        // Round 2 H2 / M1: Strictly O(N) ring_buffer salvage resists O(N^2) on 20,000 unclosed <event> tags before a trailing </event>,
        // and preserves valid events containing <event_data>/<event_log> substrings.
        var redosPayload = string.Concat(Enumerable.Repeat("""<event name="xml_deadlock_report" timestamp="2026-12-13T10:00:00Z"><data name="xml_report"><value>""", 20_000)) + "</event>";
        // Up to three timed runs after a warm-up, until one is under the bound: an O(N^2) scan takes seconds every time, while
        // one run beside the other offline lanes can lose a few hundred milliseconds to them.
        var redosResult = DeadlockXmlParser.SalvageRingBufferEvents(redosPayload, maxEvents: 10);
        var fastestMs = long.MaxValue;
        for (var run = 0; run < 3 && fastestMs >= 250; run++)
        {
            var sw = Stopwatch.StartNew();
            redosResult = DeadlockXmlParser.SalvageRingBufferEvents(redosPayload, maxEvents: 10);
            fastestMs = Math.Min(fastestMs, sw.ElapsedMilliseconds);
        }
        var eventWithEventDataTag = """<RingBufferTarget><event name="xml_deadlock_report" timestamp="2026-12-13T12:00:00Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="p1"/></victim-list><process-list><process id="p1" spid="77"><inputbuf>SELECT * FROM &lt;event_data&gt; -- <event_log/></inputbuf></process></process-list><resource-list/></deadlock></value></data></event><truncated""";
        var salvagedWithEventData = DeadlockXmlParser.SalvageRingBufferEvents(eventWithEventDataTag, maxEvents: 10);
        check(redosResult.Count == 0 && fastestMs < 250 && salvagedWithEventData.Count == 1,
            $"Round 2 H2: ScanCompleteDeadlockEvents is strictly O(N) with trailing </event> (20k repeats, fastest of up to 3 runs {fastestMs} ms < 250 ms) and preserves events containing <event_data>/<event_log>");

        // Compact zero-whitespace adjacent </event><event> blocks must NOT skip events during salvage and must retain the newest maxEvents newest-first.
        var compactAdjacent = "<RingBufferTarget>"
            + string.Concat(Enumerable.Range(1, 5).Select(i =>
                $"""<event name="xml_deadlock_report" timestamp="2026-12-13T10:0{i}:00Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="p{i}"/></victim-list><process-list><process id="p{i}" spid="{50 + i}"/></process-list><resource-list/></deadlock></value></data></event>"""))
            + "<event name=\"xml_deadlock_report\"><truncated";
        var allFive = DeadlockXmlParser.SalvageRingBufferEvents(compactAdjacent, maxEvents: 10);
        var newestTwoRing = DeadlockXmlParser.SalvageRingBufferEvents(compactAdjacent, maxEvents: 2);
        check(allFive.Count == 5
            && newestTwoRing.Count == 2
            && newestTwoRing[0].TimestampUtc == "2026-12-13T10:05:00Z"
            && newestTwoRing[1].TimestampUtc == "2026-12-13T10:04:00Z",
            "SalvageRingBufferEvents parses all adjacent zero-whitespace </event><event> blocks without skipping and keeps the newest maxEvents");

        // Performance (real production paths):
        // 1) SalvageRingBufferEvents on ~3.95M chars of truncated raw ring_buffer text (~2,800 non-deadlock filler events + 7 complete deadlocks + truncated tail).
        var fillerEvent = new StringBuilder(1_450);
        fillerEvent.Append("""<event name="sp_server_diagnostics_component_result" package="sqlserver" timestamp="2026-12-13T10:05:00.000Z">""");
        for (var f = 0; f < 14; f++)
            fillerEvent.Append($"""<data name="d{f}"><type name="s" package="p0"/><value>diagnostics_metric_val_{f:D2}</value></data>""");
        fillerEvent.Append("</event>");
        var fillerChunk = fillerEvent.ToString(); // ~1,405 chars per event => ~3.95M chars total
        var realisticRaw = new StringBuilder(4_100_000);
        realisticRaw.Append("<RingBufferTarget>");
        for (var i = 1; i <= 2; i++)
            realisticRaw.Append($"""<event name="xml_deadlock_report" timestamp="2026-12-13T10:00:0{i}.000Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="old{i}"/></victim-list><process-list><process id="old{i}" spid="{10 + i}"/></process-list><resource-list/></deadlock></value></data></event>""");
        for (var i = 0; i < 2_800; i++)
            realisticRaw.Append(fillerChunk);
        for (var i = 1; i <= 5; i++)
            realisticRaw.Append($"""<event name="xml_deadlock_report" timestamp="2026-12-13T10:30:0{i}.000Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="new{i}"/></victim-list><process-list><process id="new{i}" spid="{200 + i}"/></process-list><resource-list/></deadlock></value></data></event>""");
        realisticRaw.Append("""<event name="xml_deadlock_report" timestamp="2026-12-13T10:35:00.000Z"><data name="xml_report"><value><deadlock><truncated""");
        var realisticRawText = realisticRaw.ToString();
        var salvageResult = DeadlockXmlParser.SalvageRingBufferEvents(realisticRawText, maxEvents: 10);
        var salvageTimings = new long[3];
        for (var r = 0; r < salvageTimings.Length; r++)
        {
            var ringSw = Stopwatch.StartNew();
            salvageResult = DeadlockXmlParser.SalvageRingBufferEvents(realisticRawText, maxEvents: 10);
            ringSw.Stop();
            salvageTimings[r] = ringSw.ElapsedMilliseconds;
        }
        Array.Sort(salvageTimings);
        var medianSalvageMs = salvageTimings[1];
        Console.WriteLine($"DeadlockChecks: SalvageRingBufferEvents on {realisticRawText.Length:N0} chars raw text: median {medianSalvageMs} ms ({string.Join(", ", salvageTimings)} ms)");
        check(salvageResult.Count == 7
            && salvageResult[0].TimestampUtc == "2026-12-13T10:30:05.000Z"
            && salvageResult[4].TimestampUtc == "2026-12-13T10:30:01.000Z"
            && salvageResult[5].TimestampUtc == "2026-12-13T10:00:02.000Z"
            && salvageResult[6].TimestampUtc == "2026-12-13T10:00:01.000Z"
            && medianSalvageMs < 2_000,
            $"SalvageRingBufferEvents salvages 7 complete deadlocks newest-first from ~3.95M-char raw text in {medianSalvageMs} ms (< 2000 ms floor)");

        // 2) Normal server-shredded event rows: ExtractDeadlockFromEventXml + ParseGraph on 26 rows (TOP (defaultLimit + 1)).
        var shreddedRows = Enumerable.Range(1, 26).Select(i =>
            $"""<event name="xml_deadlock_report" timestamp="2026-12-13T10:{i:D2}:00.000Z"><data name="xml_report"><value>{ComplexDeadlockXml}</value></data></event>""").ToList();
        var parsedRowsCount = 0;
        var rowTimings = new long[3];
        // Warmup
        foreach (var ev in shreddedRows)
            if (DeadlockXmlParser.ExtractDeadlockFromEventXml(ev) is { } ex) _ = DeadlockXmlParser.ParseGraph(ex.DeadlockXml);
        for (var r = 0; r < rowTimings.Length; r++)
        {
            parsedRowsCount = 0;
            var rowSw = Stopwatch.StartNew();
            foreach (var ev in shreddedRows)
            {
                if (DeadlockXmlParser.ExtractDeadlockFromEventXml(ev) is { } ex)
                {
                    var g = DeadlockXmlParser.ParseGraph(ex.DeadlockXml);
                    if (g.Processes.Count == 3) parsedRowsCount++;
                }
            }
            rowSw.Stop();
            rowTimings[r] = rowSw.ElapsedMilliseconds;
        }
        Array.Sort(rowTimings);
        var medianRowsMs = rowTimings[1];
        Console.WriteLine($"DeadlockChecks: ExtractDeadlockFromEventXml + ParseGraph on 26 shredded event rows: median {medianRowsMs} ms ({string.Join(", ", rowTimings)} ms)");
        check(parsedRowsCount == 26 && medianRowsMs < 2_000,
            $"ExtractDeadlockFromEventXml + ParseGraph parses 26 server-shredded event rows in {medianRowsMs} ms (< 2000 ms floor)");

        // Multi-deadlock <deadlock-list> emits an informational notice (without marking truncated)
        var multiDeadlockList = """
            <deadlock-list>
              <deadlock><victim-list><victimProcess id="p1"/></victim-list><process-list><process id="p1" spid="51"/><process id="p2" spid="91"/></process-list><resource-list/></deadlock>
              <deadlock><victim-list><victimProcess id="p3"/></victim-list><process-list><process id="p3" spid="52"/></process-list><resource-list/></deadlock>
              <deadlock><victim-list><victimProcess id="p4"/></victim-list><process-list><process id="p4" spid="53"/></process-list><resource-list/></deadlock>
            </deadlock-list>
            """;
        var multiParsed = DeadlockXmlParser.ParseGraph(multiDeadlockList);
        check(multiParsed.Processes.Count == 2
            && multiParsed.Truncated is null
            && multiParsed.Notices.Any(n => n.Contains("3 deadlocks", StringComparison.Ordinal) && n.Contains("first", StringComparison.Ordinal)),
            "DeadlockXmlParser adds an informational notice when <deadlock-list> contains multiple <deadlock> elements");

        // Round 2 L2: Cross-platform Windows & POSIX .xel path leaf extraction
        check(DeadlockReader.ExtractSafeFileName(@"C:\SQL\Log\system_health_0_1337.xel") == "system_health_0_1337.xel"
            && DeadlockReader.ExtractSafeFileName("/var/opt/mssql/log/system_health_0_1337.xel") == "system_health_0_1337.xel",
            "Round 2 L2: ExtractSafeFileName strips both Windows and POSIX directory prefixes");

        // M2: Ignore preceding <action>/<data> XML and accumulate split Text/CDATA chunks strictly from <data name="xml_report">
        var eventWithActionAndSplitCdata = """
            <event name="xml_deadlock_report" timestamp="2026-12-13T11:00:00Z">
              <action name="tsql_stack"><value><frames><frame handle="0x01"/></frames></value></action>
              <data name="other_xml"><value>&lt;other&gt;not a deadlock&lt;/other&gt;</value></data>
              <data name="xml_report"><value><![CDATA[<deadlock><victim-list><victimProcess id="p1"/></victim-list>]]>&lt;process-list&gt;&lt;process id="p1" spid="99"/&gt;&lt;/process-list&gt;<![CDATA[<resource-list/></deadlock>]]></value></data>
            </event>
            """;
        var extracted = DeadlockXmlParser.ExtractDeadlockFromEventXml(eventWithActionAndSplitCdata);
        var extractedGraph = extracted is not null ? DeadlockXmlParser.ParseGraph(extracted.Value.DeadlockXml) : null;
        check(extracted is not null
            && extracted.Value.TimestampUtc == "2026-12-13T11:00:00Z"
            && extractedGraph is { Processes.Count: 1 }
            && extractedGraph.Processes[0].Spid == 99
            && extractedGraph.Processes[0].IsVictim,
            "ExtractDeadlockFromEventXml ignores <action>/other <data> and reassembles split Text/CDATA from <data name=\"xml_report\"> (M2)");

        // H4: Out-of-range integer/long attributes drop safely to null to match strict Zod bounds
        var outOfRangeXml = """
            <deadlock>
              <process-list>
                <process id="p1" spid="99999" ecid="-1" taskpriority="5000" priority="-9999" trancount="-4" currentdb="-2" waittime="-10" logused="9007199254740999">
                  <executionStack>
                    <frame procname="dbo.p" line="-5" stmtstart="-2" stmtend="-9">SELECT 1;</frame>
                  </executionStack>
                </process>
              </process-list>
              <resource-list>
                <keylock dbid="-3" objectname="dbo.T" mode="X" />
              </resource-list>
            </deadlock>
            """;
        var boundedGraph = DeadlockXmlParser.ParseGraph(outOfRangeXml);
        var bp = boundedGraph.Processes[0];
        var bf = bp.Frames[0];
        check(bp.Spid is null && bp.Ecid is null && bp.TaskPriority is null && bp.Priority is null
            && bp.TranCount is null && bp.CurrentDb is null && bp.WaitTimeMs is null && bp.LogUsed is null
            && bf.Line is null && bf.StmtStart is null && bf.StmtEnd is null
            && boundedGraph.Resources[0].DbId is null,
            "DeadlockXmlParser drops out-of-range integers/longs cleanly to match Zod result schemas (H4)");
    }

    private static async Task ReaderEditionAndFallbackChecksAsync(Action<bool, string> check)
    {
        var connId = Guid.NewGuid().ToString();
        var host = new FakeActivityHost(connId, new ServerProfile(12, "12.0.2000.8", 5, "azure_admin", false, true, true, 17));
        using var live = new LiveService(host);
        var reader = new DeadlockReader(host, live);
        var sqlRan = 0;
        reader.TestReadAsync = (_, _, _) => { sqlRan++; return Task.FromResult(new List<object?[]>()); };

        // 1. Azure SQL Database (EngineEdition == 5) gate: zero SQL executed, actionable note pointing to master.sys.event_log / DB-scoped XE.
        var azureList = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId), CancellationToken.None).ConfigureAwait(false);
        var azureGet = await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, "rb:abc"), CancellationToken.None).ConfigureAwait(false);
        check(azureList.State == "unsupported"
            && azureGet.State == "unsupported"
            && sqlRan == 0
            && azureList.Note is not null
            && azureList.Note.Contains("master.sys.event_log", StringComparison.Ordinal)
            && azureList.Note.Contains("database-scoped", StringComparison.OrdinalIgnoreCase),
            "DeadlockReader cleanly gates off Azure SQL Database (EngineEdition == 5) with zero SQL and event_log guidance");

        // 2. SQL Server 2014 (major 12, box) unsupported; SQL Server 2016 (major 13, box) and MI (edition 8) supported.
        check(DeadlockReader.UnsupportedReason(new ServerProfile(12, "12.0.5000", 3, "sa", false, true, true, 12)) is not null
            && DeadlockReader.UnsupportedReason(new ServerProfile(13, "13.0.5026", 3, "sa", false, true, true, 13)) is null
            && DeadlockReader.UnsupportedReason(new ServerProfile(12, "12.0.2000", 8, "mi_admin", false, true, true, 17)) is null,
            "DeadlockReader supports SQL Server 2016+ (box) and Azure SQL Managed Instance (EngineEdition 8) while gating SQL Server < 2016");

        // 3. Ring buffer 4 MB truncation salvage + bounded single-rollover .xel fallback + H1 (exclusive @initial_offset + shared offset hash match) + H4 (long filename bound) + M4 (canonical dedupe)
        host.SetProfile(new ServerProfile(16, "16.0.4105.2", 3, "dba", false, true, true, 16));
        var event1 = $"""<event name="xml_deadlock_report" timestamp="2026-12-13T10:15:01.500Z"><data name="xml_report"><value>{ComplexDeadlockXml}</value></data></event>""";
        // M4: Same deadlock serialized with extra whitespace/line breaks in .xel vs ring_buffer must deduplicate!
        var event1Reformatted = $"""<event name="xml_deadlock_report" timestamp="2026-12-13T10:15:01.500Z"><data name="xml_report"><value>{ComplexDeadlockXml.Replace("\n", "\n  ")}</value></data></event>""";
        var xelDeadlockA = """
            <deadlock>
              <victim-list><victimProcess id="p900" /></victim-list>
              <process-list>
                <process id="p900" spid="88" loginname="etl_user" clientapp="Loader" hostname="ETL-01" waittime="320" currentdbname="Warehouse"><inputbuf>DELETE FROM dbo.Stage;</inputbuf></process>
                <process id="p901" spid="91" loginname="app_user" clientapp="Api" hostname="API-01" waittime="210" currentdbname="Warehouse"><inputbuf>UPDATE dbo.Stage SET Flag = 1;</inputbuf></process>
              </process-list>
              <resource-list>
                <pagelock fileid="1" pageid="4821" dbid="9" objectname="Warehouse.dbo.Stage" mode="IX">
                  <owner-list><owner id="p901" mode="IX" /></owner-list>
                  <waiter-list><waiter id="p900" mode="X" requestType="wait" /></waiter-list>
                </pagelock>
              </resource-list>
            </deadlock>
            """;
        var xelDeadlockB = """
            <deadlock>
              <victim-list><victimProcess id="p950" /></victim-list>
              <process-list>
                <process id="p950" spid="95" loginname="billing_user" clientapp="BillingApi" hostname="API-02" waittime="410" currentdbname="Billing"><inputbuf>UPDATE dbo.Invoices SET Paid = 1;</inputbuf></process>
                <process id="p951" spid="96" loginname="sync_user" clientapp="SyncJob" hostname="BATCH-01" waittime="290" currentdbname="Billing"><inputbuf>DELETE FROM dbo.Invoices WHERE Void = 1;</inputbuf></process>
              </process-list>
              <resource-list>
                <keylock hobtid="123456" dbid="11" objectname="Billing.dbo.Invoices" indexname="PK_Invoices" mode="X">
                  <owner-list><owner id="p951" mode="X" /></owner-list>
                  <waiter-list><waiter id="p950" mode="U" requestType="wait" /></waiter-list>
                </keylock>
              </resource-list>
            </deadlock>
            """;
        var event2A = $"""<event name="xml_deadlock_report" timestamp="2026-12-13T10:12:00.000Z"><data name="xml_report"><value>{xelDeadlockA}</value></data></event>""";
        var event2B = $"""<event name="xml_deadlock_report" timestamp="2026-12-13T10:12:01.000Z"><data name="xml_report"><value>{xelDeadlockB}</value></data></event>""";
        var truncatedRing = "<RingBufferTarget>" + event1 + "<event name=\"xml_deadlock_report\" timestamp=\"2026-12-13T10:00:00Z\"><data name=\"xml_report\"><value><deadlock><truncated";
        var longXelFileName = @"C:\SQL\Log\" + new string('x', 280) + ".xel";
        var queriesSeen = new List<string>();
        string? seenXelParam = null;

        // Shared buffer mock: BOTH event2A and event2B live at file_offset = 81920L, and event1Reformatted lives at 163840L.
        // Enforces SQL Server's real fn_xe_file_target_read_file exclusive skip: f.file_offset > @initial_offset!
        var mockXelRows = new List<(string FileName, long Offset, string EventXml)>
        {
            (longXelFileName, 163840L, event1Reformatted),
            (longXelFileName, 81920L, event2A),
            (longXelFileName, 81920L, event2B)
        };

        reader.TestReadAsync = (stmt, values, _) =>
        {
            queriesSeen.Add(stmt.Id);
            if (stmt.Id == "ringBuffer")
                return Task.FromResult(new List<object?[]> { new object?[] { null, true, truncatedRing, false } });
            if (stmt.Id == "eventFileTarget")
                return Task.FromResult(new List<object?[]> { new object?[] { $"""<EventFileTarget><File name="{longXelFileName}"/></EventFileTarget>""" } });
            if (stmt.Id == "xelFileList")
            {
                seenXelParam = values["@xel_file"] as string;
                var initialOffset = values["@initial_offset"] is long lo ? (long?)lo : null;
                var cap = Convert.ToInt32(values["@row_cap"]);
                var filtered = mockXelRows
                    .Where(r => initialOffset is null || r.Offset > initialOffset.Value)
                    .OrderByDescending(r => r.Offset)
                    .Take(cap)
                    .Select(r => new object?[] { r.FileName, r.Offset, r.EventXml })
                    .ToList();
                return Task.FromResult(filtered);
            }
            if (stmt.Id == "xelFileSingle")
            {
                // Enforce SQL Server's real exclusive-skip semantics: passing @initial_offset = @target_offset returns 0 rows!
                var initialOffset = values["@initial_offset"] is long lo ? (long?)lo : null;
                var targetOffset = Convert.ToInt64(values["@target_offset"]);
                var filtered = mockXelRows
                    .Where(r => (initialOffset is null || r.Offset > initialOffset.Value) && r.Offset == targetOffset)
                    .Take(DeadlockReader.SingleOffsetMaxRows)
                    .Select(r => new object?[] { r.FileName, r.Offset, r.EventXml })
                    .ToList();
                return Task.FromResult(filtered);
            }
            return Task.FromResult(new List<object?[]>());
        };

        var list = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 10), CancellationToken.None).ConfigureAwait(false);
        var entryB = list.Entries.FirstOrDefault(e => e.VictimSpid == 95);
        var entryA = list.Entries.FirstOrDefault(e => e.VictimSpid == 88);
        var entry1 = list.Entries.FirstOrDefault(e => e.VictimSpid == 54);
        check(list.State == "ok"
            && list.RingBufferTruncated == true
            && list.SourceUsed == "both"
            && list.Entries.Count == 3 // M4: event1 and event1Reformatted deduplicated to 1 entry!
            && entry1 is { Source: "xel", FileOffset: 163840L } // Prefers xel metadata on dedupe
            && entry1.FileName is { Length: <= 260 } // H4: long filename bounded <= 260 chars
            && entryA is { Source: "xel", FileOffset: 81920L }
            && entryB is { Source: "xel", FileOffset: 81920L }
            && entryA.Id != entryB.Id
            && seenXelParam == longXelFileName
            && queriesSeen.SequenceEqual(["ringBuffer", "eventFileTarget", "xelFileList"]),
            "DeadlockReader deduplicates reformatted ring_buffer/.xel copies (M4), bounds long fileName <= 260 (H4), and tracks distinct ids for shared file_offset");

        // 4. H1: deadlocks.get returns XML only (omits duplicated Graph DTO) to stay well under the 16 MiB response cap,
        // and after Forget(), cold deadlocks.get for BOTH events sharing file_offset=81920 passes DBNull @initial_offset and disambiguates by hash!
        var beforeGet = queriesSeen.Count;
        var cachedGet = await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, entry1!.Id), CancellationToken.None).ConfigureAwait(false);
        var cachedParsed = cachedGet.Xml is not null ? DeadlockXmlParser.ParseGraph(cachedGet.Xml) : null;
        check(cachedGet.State == "present"
            && cachedGet.Graph is null
            && cachedGet.Xml is not null
            && cachedParsed is { Processes.Count: 3, Resources.Count: 4 }
            && queriesSeen.Count == beforeGet,
            "deadlocks.get returns cached deadlock XML (omitting duplicated Graph DTO) without re-scanning SQL Server");

        reader.Forget(connId);
        var coldGetB = await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, entryB!.Id, "xel"), CancellationToken.None).ConfigureAwait(false);
        var coldGetA = await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, entryA!.Id, "xel"), CancellationToken.None).ConfigureAwait(false);
        var coldMiss = await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, "xel:81920:0000000000000000", "xel"), CancellationToken.None).ConfigureAwait(false);
        var coldParsedB = coldGetB.Xml is not null ? DeadlockXmlParser.ParseGraph(coldGetB.Xml) : null;
        var coldParsedA = coldGetA.Xml is not null ? DeadlockXmlParser.ParseGraph(coldGetA.Xml) : null;
        check(coldGetB.State == "present"
            && coldGetB.Graph is null
            && coldParsedB?.Processes.FirstOrDefault(p => p.IsVictim)?.Spid == 95
            && coldGetA.State == "present"
            && coldGetA.Graph is null
            && coldParsedA?.Processes.FirstOrDefault(p => p.IsVictim)?.Spid == 88
            && coldMiss.State == "notFound"
            && queriesSeen[^1] == "xelFileSingle",
            "H1: cold deadlocks.get works under exclusive fn_xe_file_target_read_file offset semantics and disambiguates multiple events sharing one file_offset by hash");

        // SQL Server sometimes writes an identifier literally into a quoted XE attribute.
        static string ReportEvent(string time, string payload) =>
            $"""<event name="xml_deadlock_report" timestamp="{time}"><data name="xml_report"><value>{payload}</value></data><action name="other"><value>unrelated</value></action></event>""";
        const string bare = """
            <deadlock victim="p"><process-list><process id="p" spid="71" currentdbname='R&D &amp; &#x41; &#66; <costs>'>
            <inputbuf><![CDATA[SELECT '</deadlock><fake name="a&b">']]></inputbuf></process></process-list>
            <resource-list><objectlock id="l" objectname="dbo.[R&D costs</value>]"/></resource-list></deadlock>
            """;
        const string broken = """<deadlock><resource-list><objectlock objectname="R&D"></resource-list></deadlock>""";
        const string failedTime = "2026-12-13T11:26:00Z";
        var literal = ReportEvent("2026-12-13T11:24:00Z", "\r\n  " + bare);
        var wrapped = ReportEvent("2026-12-13T11:25:00Z", "<![CDATA[" + bare.Replace("]]>", "]]]]><![CDATA[>", StringComparison.Ordinal) + "]]>");
        var unreadable = ReportEvent(failedTime, broken);
        var rootEvent = ReportEvent(failedTime, """<deadlock name="A&B"><resource-list/></deadlock>""");
        var rootReport = DeadlockXmlParser.ExtractDeadlockFromEventXml(rootEvent);
        check(rootReport is { } extractedRoot && DeadlockXmlParser.ParseReport(extractedRoot.DeadlockXml, out var fixedRoot) is not null
            && fixedRoot.Contains("A&amp;B", StringComparison.Ordinal),
            "a bare ampersand on the report root can be recovered before the XML reader enters the graph");
        var invalidAction = """<event><action name="sql_text"><value><deadlock name="A&B"/></value></action></event>""";
        check(DeadlockXmlParser.ExtractDeadlockFromEventXml(invalidAction) is null,
            "a malformed action cannot supply a deadlock report");

        mockXelRows.AddRange([(longXelFileName, 245760L, literal), (longXelFileName, 245760L, wrapped), (longXelFileName, 245760L, unreadable)]);
        var reports = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 10), CancellationToken.None);
        var fixedEntries = reports.Entries.Where(entry => entry.Database == "R&D & A B <costs>").ToList();
        var unreadableEntry = reports.Entries.FirstOrDefault(entry => entry.TimestampUtc == failedTime);
        check(reports.Entries.Count == 6 && fixedEntries.Count == 2 && unreadableEntry?.Summary.Contains("could not be read", StringComparison.Ordinal) == true,
            "Recent Deadlocks lists bare XML and CDATA identifiers alongside a timestamped unreadable report");
        var newEntries = reports.Entries.Where(entry => entry.FileOffset == 245760L).ToList();
        var warmReports = await Task.WhenAll(newEntries.Select(entry =>
            reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, entry.Id), CancellationToken.None)));
        reader.Forget(connId);
        foreach (var (entry, warm) in newEntries.Zip(warmReports))
        {
            var cold = await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, entry.Id, "xel"), CancellationToken.None);
            check(warm.State == "present" && cold.State == "present" && warm.Xml == cold.Xml && (entry == unreadableEntry
                ? cold.Xml == broken
                : cold.Xml is not null && DeadlockXmlParser.ParseGraph(cold.Xml).Processes[0] is { CurrentDbName: "R&D & A B <costs>", InputBuffer: "SELECT '</deadlock><fake name=\"a&b\">'" }),
                "Open XML preserves unrepairable reports and only escapes bare attribute characters on a cached or cold read");
        }
        mockXelRows.RemoveAll(row => row.Offset == 245760L);

        // 5. H2: XelFileList newest-first ordering keeps the newest `limit` deadlocks when a rollover file has > limit deadlocks.
        var manyXelRows = Enumerable.Range(1, 5).Select(i =>
        {
            var xml = $"""<event name="xml_deadlock_report" timestamp="2026-12-13T10:0{i}:00Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="p{i}"/></victim-list><process-list><process id="p{i}" spid="{100 + i}"/></process-list><resource-list/></deadlock></value></data></event>""";
            return (FileName: @"C:\SQL\Log\system_health_0_1337.xel", Offset: (long)(i * 4096), EventXml: xml);
        }).ToList();
        reader.TestReadAsync = (stmt, values, _) =>
        {
            if (stmt.Id == "ringBuffer") return Task.FromResult(new List<object?[]>());
            if (stmt.Id == "eventFileTarget")
                return Task.FromResult(new List<object?[]> { new object?[] { """<EventFileTarget><File name="C:\SQL\Log\system_health_0_1337.xel"/></EventFileTarget>""" } });
            if (stmt.Id == "xelFileList")
            {
                var cap = Convert.ToInt32(values["@row_cap"]);
                // Mirrors SQL ORDER BY f.file_offset DESC
                return Task.FromResult(manyXelRows.OrderByDescending(r => r.Offset).Take(cap).Select(r => new object?[] { r.FileName, r.Offset, r.EventXml }).ToList());
            }
            return Task.FromResult(new List<object?[]>());
        };
        var newestTwo = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 2), CancellationToken.None).ConfigureAwait(false);
        check(newestTwo.State == "ok"
            && newestTwo.Truncated == true
            && newestTwo.Entries.Count == 2
            && newestTwo.Entries[0].VictimSpid == 105
            && newestTwo.Entries[1].VictimSpid == 104,
            "H2: XelFileList returns the newest `limit` deadlocks (highest file_offset) and sets truncated=true when file has more");

        // 6. SQL error 9400 fallback triggers ringBufferRawFallback cleanly.
        queriesSeen.Clear();
        reader.TestReadAsync = (stmt, _, _) =>
        {
            queriesSeen.Add(stmt.Id);
            if (stmt.Id == "ringBuffer") throw CreateSqlException(9400, "XML parsing: unexpected end of input");
            if (stmt.Id == "ringBufferRawFallback")
                return Task.FromResult(new List<object?[]> { new object?[] { truncatedRing } });
            return Task.FromResult(new List<object?[]>());
        };
        var err9400List = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 5), CancellationToken.None).ConfigureAwait(false);
        check(err9400List.State == "ok"
            && err9400List.RingBufferTruncated == true
            && err9400List.Entries.Count == 1
            && queriesSeen.Contains("ringBufferRawFallback"),
            "DeadlockReader catches SQL error 9400 on ring_buffer and salvages complete events via ringBufferRawFallback");

        // 7. Permission denied (SQL 297) maps to state=permissionDenied naming VIEW SERVER PERFORMANCE STATE on SQL 2022+.
        reader.TestReadAsync = (_, _, _) => throw CreateSqlException(297, "The user does not have permission to perform this action.");
        var denied = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId), CancellationToken.None).ConfigureAwait(false);
        check(denied.State == "permissionDenied"
            && denied.Note is not null
            && denied.Note.Contains("VIEW SERVER PERFORMANCE STATE", StringComparison.Ordinal),
            "DeadlockReader maps SQL error 297 to permissionDenied with VIEW SERVER PERFORMANCE STATE on SQL Server 2022+");

        // 8. M3: Non-permission SqlException (e.g., LOCK_TIMEOUT 1222) returns state=error with ActivityError instead of throwing unhandled.
        reader.TestReadAsync = (_, _, _) => throw CreateSqlException(1222, "Lock request time out period exceeded.");
        var lockTimeout = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId), CancellationToken.None).ConfigureAwait(false);
        check(lockTimeout.State == "error" && lockTimeout.Error is not null,
            "M3: ReadListAsync catches non-permission SqlException (e.g., LOCK_TIMEOUT 1222) cleanly as state=error");

        // 9. M3: Racing disconnect during ReadListAsync never repopulates the per-connection cache.
        reader.Forget(connId);
        reader.TestReadAsync = (stmt, _, _) =>
        {
            if (stmt.Id == "ringBuffer")
            {
                host.SetConnected(false);
                reader.Forget(connId);
                return Task.FromResult(new List<object?[]> { new object?[] { event1, false, null, false } });
            }
            return Task.FromResult(new List<object?[]>());
        };
        var raceList = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 5), CancellationToken.None).ConfigureAwait(false);
        host.SetConnected(true);
        var afterRaceGet = raceList.Entries.Count > 0
            ? await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, raceList.Entries[0].Id), CancellationToken.None).ConfigureAwait(false)
            : null;
        check(afterRaceGet is { State: "notFound" },
            "M3: ReadListAsync does not repopulate cache if connection disconnects mid-flight");

        // 10. Server-side shredded multi-row ringBuffer (0 deadlocks placeholder + N deadlocks newest-first + > limit truncation)
        queriesSeen.Clear();
        reader.TestReadAsync = (stmt, values, _) =>
        {
            queriesSeen.Add(stmt.Id);
            if (stmt.Id == "ringBuffer")
            {
                // OUTER APPLY returns 1 row with NULL event_xml when ring_buffer has 0 deadlocks
                return Task.FromResult(new List<object?[]> { new object?[] { null, false, null, false } });
            }
            return Task.FromResult(new List<object?[]>());
        };
        var emptyRing = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 5), CancellationToken.None).ConfigureAwait(false);
        check(emptyRing.State == "empty" && emptyRing.SourceUsed == "ring_buffer" && emptyRing.RingBufferTruncated is null && emptyRing.CoverageLost is null,
            "DeadlockReader handles OUTER APPLY 0-deadlock ring_buffer placeholder row cleanly as state=empty with CoverageLost=null");

        // 10b. OUTER APPLY 0-deadlock placeholder row with output_truncated = 1 ([null, false, null, true]):
        // must set RingBufferTruncated=true, run XelFileList, and surface an accurate empty-state note when .xel is unavailable.
        queriesSeen.Clear();
        var placeholderXelEvent = """<event name="xml_deadlock_report" timestamp="2026-12-13T09:55:00.000Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="px1"/></victim-list><process-list><process id="px1" spid="640"/></process-list><resource-list/></deadlock></value></data></event>""";
        reader.TestReadAsync = (stmt, _, _) =>
        {
            queriesSeen.Add(stmt.Id);
            if (stmt.Id == "ringBuffer")
                return Task.FromResult(new List<object?[]> { new object?[] { null, false, null, true } });
            if (stmt.Id == "eventFileTarget")
                return Task.FromResult(new List<object?[]> { new object?[] { """<EventFileTarget><File name="C:\SQL\Log\system_health_0_1337.xel"/></EventFileTarget>""" } });
            if (stmt.Id == "xelFileList")
                return Task.FromResult(new List<object?[]> { new object?[] { @"C:\SQL\Log\system_health_0_1337.xel", 40960L, placeholderXelEvent } });
            return Task.FromResult(new List<object?[]>());
        };
        var placeholderWithXel = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 5), CancellationToken.None).ConfigureAwait(false);

        reader.TestReadAsync = (stmt, _, _) =>
        {
            if (stmt.Id == "ringBuffer")
                return Task.FromResult(new List<object?[]> { new object?[] { null, false, null, true } });
            return Task.FromResult(new List<object?[]>());
        };
        var placeholderNoXel = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 5), CancellationToken.None).ConfigureAwait(false);
        check(placeholderWithXel.State == "ok"
            && placeholderWithXel.RingBufferTruncated == true
            && placeholderWithXel.CoverageLost is null
            && placeholderWithXel.SourceUsed == "both"
            && queriesSeen.Contains("xelFileList")
            && placeholderWithXel.Entries.Count == 1
            && placeholderWithXel.Entries[0].VictimSpid == 640
            && placeholderNoXel.State == "empty"
            && placeholderNoXel.SourceUsed == "ring_buffer"
            && placeholderNoXel.RingBufferTruncated == true
            && placeholderNoXel.CoverageLost == true
            && placeholderNoXel.Note is not null
            && placeholderNoXel.Note.Contains("truncated=\"1\"", StringComparison.Ordinal)
            && placeholderNoXel.Note.Contains("newest ring_buffer events were left out", StringComparison.OrdinalIgnoreCase),
            "OUTER APPLY 0-deadlock placeholder row with output_truncated=1 sets RingBufferTruncated, runs XelFileList, clears CoverageLost when supplemented, and sets CoverageLost when .xel is unavailable");

        // 11. Must fix 1: Valid-XML ring_buffer with output_truncated = 1 (truncated="1") ALWAYS runs XelFileList even when
        // 26+ older deadlock rows already exist in ring_buffer; newest .xel deadlock sorts first and RingBufferTruncated == true.
        queriesSeen.Clear();
        var olderRingRows = Enumerable.Range(1, 26).Reverse().Select(i =>
        {
            var xml = $"""<event name="xml_deadlock_report" timestamp="2026-12-13T08:{i:D2}:00.000Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="old{i}"/></victim-list><process-list><process id="old{i}" spid="{500 + i}"/></process-list><resource-list/></deadlock></value></data></event>""";
            return new object?[] { xml, false, null, true };
        }).ToList();
        var newerXelA = """<event name="xml_deadlock_report" timestamp="2026-12-13T09:58:00.000Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="newA"/></victim-list><process-list><process id="newA" spid="701"/></process-list><resource-list/></deadlock></value></data></event>""";
        var newerXelB = """<event name="xml_deadlock_report" timestamp="2026-12-13T09:59:00.000Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="newB"/></victim-list><process-list><process id="newB" spid="702"/></process-list><resource-list/></deadlock></value></data></event>""";
        reader.TestReadAsync = (stmt, _, _) =>
        {
            queriesSeen.Add(stmt.Id);
            if (stmt.Id == "ringBuffer")
                return Task.FromResult(olderRingRows);
            if (stmt.Id == "eventFileTarget")
                return Task.FromResult(new List<object?[]> { new object?[] { """<EventFileTarget><File name="C:\SQL\Log\system_health_0_1337.xel"/></EventFileTarget>""" } });
            if (stmt.Id == "xelFileList")
                return Task.FromResult(new List<object?[]>
                {
                    new object?[] { @"C:\SQL\Log\system_health_0_1337.xel", 204800L, newerXelB },
                    new object?[] { @"C:\SQL\Log\system_health_0_1337.xel", 196608L, newerXelA }
                });
            return Task.FromResult(new List<object?[]>());
        };
        var outputTruncatedList = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 25), CancellationToken.None).ConfigureAwait(false);
        check(outputTruncatedList.State == "ok"
            && outputTruncatedList.RingBufferTruncated == true
            && outputTruncatedList.SourceUsed == "both"
            && outputTruncatedList.Truncated == true
            && outputTruncatedList.CoverageLost is null
            && queriesSeen.Contains("xelFileList")
            && outputTruncatedList.Entries.Count == 25
            && outputTruncatedList.Entries[0].VictimSpid == 702
            && outputTruncatedList.Entries[0].Source == "xel"
            && outputTruncatedList.Entries[1].VictimSpid == 701
            && outputTruncatedList.Note is not null
            && outputTruncatedList.Note.Contains("truncated=\"1\"", StringComparison.Ordinal)
            && outputTruncatedList.Note.Contains(".xel", StringComparison.OrdinalIgnoreCase),
            "output_truncated=1 cleanly supplemented by .xel sets Truncated=true for >limit pagination while keeping CoverageLost=null");

        // 11b. When output_truncated = 1 and the .xel read fails, the note clearly says the newest ring_buffer events were left out.
        reader.TestReadAsync = (stmt, _, _) =>
        {
            if (stmt.Id == "ringBuffer")
                return Task.FromResult(olderRingRows);
            if (stmt.Id == "eventFileTarget")
                return Task.FromResult(new List<object?[]> { new object?[] { """<EventFileTarget><File name="C:\SQL\Log\system_health_0_1337.xel"/></EventFileTarget>""" } });
            if (stmt.Id == "xelFileList")
                throw CreateSqlException(297, "The user does not have permission to perform this action.");
            return Task.FromResult(new List<object?[]>());
        };
        var outputTruncatedNoXel = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 25), CancellationToken.None).ConfigureAwait(false);
        check(outputTruncatedNoXel.State == "ok"
            && outputTruncatedNoXel.RingBufferTruncated == true
            && outputTruncatedNoXel.CoverageLost == true
            && outputTruncatedNoXel.SourceUsed == "ring_buffer"
            && outputTruncatedNoXel.Note is not null
            && outputTruncatedNoXel.Note.Contains("newest ring_buffer events were left out", StringComparison.OrdinalIgnoreCase),
            "output_truncated=1 with inaccessible .xel sets RingBufferTruncated and CoverageLost=true and clearly notes that the newest ring_buffer events were left out");

        // 12. Honest UTF-16 8 MiB cache budget: uncacheable rb: entries are omitted monotonically in order (never skipping
        // a newer large rb: entry to include an older tiny rb: entry), truncated=true and a budget note are set, and every
        // returned rb: entry succeeds on deadlocks.get.
        var bigPad = new string('A', 1_800_000); // ~3.6 MiB UTF-16 per deadlock => 2 fit (~7.2 MiB), 3rd (~10.8 MiB) exhausts budget
        var bigRbEvents = Enumerable.Range(1, 3).Select(i =>
            $"""<event name="xml_deadlock_report" timestamp="2026-12-13T11:0{i + 1}:00Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="bp{i}"/></victim-list><process-list><process id="bp{i}" spid="{300 + i}"><inputbuf>{bigPad}{i}</inputbuf></process></process-list><resource-list/></deadlock></value></data></event>""").ToList();
        var olderTinyRbEvent = """<event name="xml_deadlock_report" timestamp="2026-12-13T11:01:00Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="bp0"/></victim-list><process-list><process id="bp0" spid="299"><inputbuf>SELECT 1;</inputbuf></process></process-list><resource-list/></deadlock></value></data></event>""";
        reader.TestReadAsync = (stmt, _, _) =>
        {
            if (stmt.Id == "ringBuffer")
            {
                var rows = bigRbEvents.AsEnumerable().Reverse().Select(ev => new object?[] { ev, false, null, false }).ToList();
                rows.Add([olderTinyRbEvent, false, null, false]);
                return Task.FromResult(rows);
            }
            return Task.FromResult(new List<object?[]>());
        };
        var budgetedList = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 10), CancellationToken.None).ConfigureAwait(false);
        var allBudgetedPresent = true;
        foreach (var entry in budgetedList.Entries)
        {
            var res = await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, entry.Id), CancellationToken.None).ConfigureAwait(false);
            if (res.State != "present" || res.Xml is null) allBudgetedPresent = false;
        }
        check(budgetedList.State == "ok"
            && budgetedList.Entries.Count == 2
            && budgetedList.Entries.All(e => e.VictimSpid != 299)
            && budgetedList.Truncated == true
            && budgetedList.CoverageLost == true
            && budgetedList.Note is not null && budgetedList.Note.Contains("8 MiB", StringComparison.Ordinal)
            && allBudgetedPresent,
            "ConnectionDeadlockCache counts UTF-16 memory against 8 MiB, sets CoverageLost=true, omits older rb: entries monotonically, and serves every listed rb: entry");

        // 13. Hardening: cumulative 16 Mi-character per-refresh read budget stops reading additional rows, marks truncated=true, and adds a note.
        var largeXelPad = new string('B', 3_600_000); // ~3.6M chars per row => 4 rows (~14.4M) accepted, 5th (~18M > 16 Mi) stops reading
        var hugeXelRows = Enumerable.Range(1, 6).Reverse().Select(i =>
        {
            var ev = $"""<event name="xml_deadlock_report" timestamp="2026-12-13T12:0{i}:00Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="xp{i}"/></victim-list><process-list><process id="xp{i}" spid="{600 + i}"><inputbuf>{largeXelPad}{i}</inputbuf></process></process-list><resource-list/></deadlock></value></data></event>""";
            return new object?[] { @"C:\SQL\Log\system_health_0_1337.xel", (long)(i * 8192), ev };
        }).ToList();
        reader.TestReadAsync = (stmt, _, _) =>
        {
            if (stmt.Id == "ringBuffer") return Task.FromResult(new List<object?[]>());
            if (stmt.Id == "eventFileTarget")
                return Task.FromResult(new List<object?[]> { new object?[] { """<EventFileTarget><File name="C:\SQL\Log\system_health_0_1337.xel"/></EventFileTarget>""" } });
            if (stmt.Id == "xelFileList") return Task.FromResult(hugeXelRows);
            return Task.FromResult(new List<object?[]>());
        };
        var readBudgeted = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 10), CancellationToken.None).ConfigureAwait(false);
        check(readBudgeted.State == "ok"
            && readBudgeted.Truncated == true
            && readBudgeted.CoverageLost == true
            && readBudgeted.Entries.Count == 4
            && readBudgeted.Note is not null
            && readBudgeted.Note.Contains("16 Mi-character", StringComparison.Ordinal),
            "DeadlockReader stops reading rows past the 16 Mi-character per-refresh read budget, sets truncated=true and CoverageLost=true, and explains in Note");

        // 13b. High-severity isolation: stale ring_buffer rows with output_truncated=1 totaling >= 18M chars MUST NOT
        // block or starve XelFileList; XelFileList still runs with its own guaranteed budget and newer .xel rows sort first.
        queriesSeen.Clear();
        var hugeStaleRingRows = Enumerable.Range(1, 5).Reverse().Select(i =>
        {
            var ev = $"""<event name="xml_deadlock_report" timestamp="2026-12-13T07:0{i}:00Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="sr{i}"/></victim-list><process-list><process id="sr{i}" spid="{400 + i}"><inputbuf>{largeXelPad}{i}</inputbuf></process></process-list><resource-list/></deadlock></value></data></event>""";
            return new object?[] { ev, false, null, true };
        }).ToList();
        var freshXel1 = """<event name="xml_deadlock_report" timestamp="2026-12-13T13:01:00Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="fx1"/></victim-list><process-list><process id="fx1" spid="801"/></process-list><resource-list/></deadlock></value></data></event>""";
        var freshXel2 = """<event name="xml_deadlock_report" timestamp="2026-12-13T13:02:00Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="fx2"/></victim-list><process-list><process id="fx2" spid="802"/></process-list><resource-list/></deadlock></value></data></event>""";
        reader.TestReadAsync = (stmt, _, _) =>
        {
            queriesSeen.Add(stmt.Id);
            if (stmt.Id == "ringBuffer") return Task.FromResult(hugeStaleRingRows);
            if (stmt.Id == "eventFileTarget")
                return Task.FromResult(new List<object?[]> { new object?[] { """<EventFileTarget><File name="C:\SQL\Log\system_health_0_1337.xel"/></EventFileTarget>""" } });
            if (stmt.Id == "xelFileList")
                return Task.FromResult(new List<object?[]>
                {
                    new object?[] { @"C:\SQL\Log\system_health_0_1337.xel", 327680L, freshXel2 },
                    new object?[] { @"C:\SQL\Log\system_health_0_1337.xel", 319488L, freshXel1 }
                });
            return Task.FromResult(new List<object?[]>());
        };
        var nonStarved = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 10), CancellationToken.None).ConfigureAwait(false);
        check(nonStarved.State == "ok"
            && nonStarved.RingBufferTruncated == true
            && nonStarved.Truncated == true
            && nonStarved.CoverageLost == true
            && nonStarved.SourceUsed == "both"
            && queriesSeen.Contains("xelFileList")
            && nonStarved.Entries.Count >= 2
            && nonStarved.Entries[0].VictimSpid == 802
            && nonStarved.Entries[0].Source == "xel"
            && nonStarved.Entries[1].VictimSpid == 801
            && nonStarved.Entries[1].Source == "xel"
            && nonStarved.Note is not null
            && nonStarved.Note.Contains("truncated=\"1\"", StringComparison.Ordinal)
            && nonStarved.Note.Contains("16 Mi-character", StringComparison.Ordinal),
            "Large stale ring_buffer rows (>=18M chars) with output_truncated=1 never starve XelFileList; newest .xel deadlocks still sort first");

        // 14. Scratch database suffix _dl is sweepable by ScratchDatabase.SweepAsync.
        check(ScratchDatabase.Sweepable("VariaScratch_20261018120000_0123abcd_dl")
            && !ScratchDatabase.Sweepable("VariaScratch_20261018120000_0123abcd_dlx"),
            "Deadlocks live scratch database suffix (_dl) matches ScratchDatabase.Sweepable");

        // 15. Slow .xel read hitting its linked time budget preserves already-parsed ring_buffer results, sets
        // Truncated=true, and notes the time-budget fallback instead of failing with TIMEOUT.
        var savedBudget = reader.ListBudgetMs;
        try
        {
            reader.ListBudgetMs = 300;
            reader.TestReadAsync = async (stmt, _, ct) =>
            {
                if (stmt.Id == "ringBuffer")
                    return [new object?[] { event1, false, null, true }];
                if (stmt.Id == "eventFileTarget")
                    return [new object?[] { """<EventFileTarget><File name="C:\SQL\Log\system_health_0_1337.xel"/></EventFileTarget>""" }];
                if (stmt.Id == "xelFileList")
                {
                    await Task.Delay(Timeout.Infinite, ct).ConfigureAwait(false);
                }
                return [];
            };
            var xelTimedOutList = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 25), CancellationToken.None).ConfigureAwait(false);
            check(xelTimedOutList.State == "ok"
                && xelTimedOutList.Entries.Count == 1
                && xelTimedOutList.Entries[0].VictimSpid == 54
                && xelTimedOutList.SourceUsed == "ring_buffer"
                && xelTimedOutList.RingBufferTruncated == true
                && xelTimedOutList.Truncated == true
                && xelTimedOutList.CoverageLost == true
                && xelTimedOutList.Note is not null
                && xelTimedOutList.Note.Contains("time budget", StringComparison.OrdinalIgnoreCase)
                && xelTimedOutList.Note.Contains("showing ring_buffer results", StringComparison.OrdinalIgnoreCase),
                "Slow .xel read cancelled by its linked time budget returns state=ok with ring_buffer entries, Truncated=true, CoverageLost=true, and a time-budget note");

            // 15b. Explicit caller cancellation during .xel read is never swallowed.
            reader.ListBudgetMs = 15_000;
            var xelStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            reader.TestReadAsync = async (stmt, _, ct) =>
            {
                if (stmt.Id == "ringBuffer")
                    return [new object?[] { event1, false, null, true }];
                if (stmt.Id == "eventFileTarget")
                    return [new object?[] { """<EventFileTarget><File name="C:\SQL\Log\system_health_0_1337.xel"/></EventFileTarget>""" }];
                if (stmt.Id == "xelFileList")
                {
                    xelStarted.TrySetResult();
                    await Task.Delay(Timeout.Infinite, ct).ConfigureAwait(false);
                }
                return [];
            };
            using var callerCts = new CancellationTokenSource();
            var listTask = reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 25), callerCts.Token);
            await xelStarted.Task.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
            callerCts.Cancel();
            var callerCancelled = false;
            try { await listTask.ConfigureAwait(false); }
            catch (OperationCanceledException) { callerCancelled = true; }
            check(callerCancelled, "Explicit caller cancellation during .xel phase propagates OperationCanceledException without being swallowed");

            // 15c. Explicit caller cancellation right after RingBuffer finishes (even when remaining .xel budget <= 0) is never swallowed as xelTimedOut.
            reader.ListBudgetMs = 150;
            using var postRingCts = new CancellationTokenSource();
            reader.TestReadAsync = async (stmt, _, _) =>
            {
                if (stmt.Id == "ringBuffer")
                {
                    await Task.Delay(120).ConfigureAwait(false);
                    postRingCts.Cancel();
                    return [new object?[] { event1, false, null, true }];
                }
                return [];
            };
            var postRingCancelled = false;
            try { await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 25), postRingCts.Token).ConfigureAwait(false); }
            catch (OperationCanceledException) { postRingCancelled = true; }
            check(postRingCancelled, "Explicit caller cancellation after RingBuffer completes propagates OperationCanceledException even when .xel remaining budget <= 0");
        }
        finally
        {
            reader.ListBudgetMs = savedBudget;
        }
    }

    /// <summary>Live SQL Server checks for QOL-17 (deadlocks.list / deadlocks.get): runs deadlocks.list on the live
    /// test server and records elapsed ms; when VARIA_TEST_SQL_SCRATCH=1, provokes a real 2-session deadlock in a
    /// marked scratch database and asserts it comes back from system_health via deadlocks.list and deadlocks.get.</summary>
    public static async Task LiveAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, JsonSerializerOptions json)
    {
        var liveHost = (ILiveHost)service;
        var profile = liveHost.Profile(info.Id);
        if (profile is null)
        {
            Console.WriteLine("Deadlocks live checks skipped: no active server profile.");
            return;
        }

        async Task<T> Call<T>(string method, object args) =>
            (T)await service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, json), json).ConfigureAwait(false);

        // 1. Run deadlocks.list on the live server and record elapsed time so ring-buffer + .xel costs are tracked.
        var initial = await Call<DeadlocksListResult>("deadlocks.list", new DeadlocksListArgs(Guid.NewGuid().ToString(), info.Id, 25)).ConfigureAwait(false);
        Console.WriteLine($"Deadlocks live: deadlocks.list state={initial.State} entries={initial.Entries.Count} source={initial.SourceUsed ?? "none"} truncated={initial.Truncated ?? false} rbTruncated={initial.RingBufferTruncated ?? false} elapsed={initial.ElapsedMs} ms");

        if (DeadlockReader.UnsupportedReason(profile) is not null)
        {
            check(initial.State == "unsupported", "Deadlocks live: unsupported server returns state=unsupported cleanly");
            return;
        }

        check(initial.State is "ok" or "empty" or "unavailable",
            $"Deadlocks live: deadlocks.list returned {initial.State} (error: {initial.Error?.Code} {initial.Error?.Message})");

        // Verify RingBufferTruncated matches SQL Server's actual /RingBufferTarget/@truncated (or invalid-XML truncation).
        if (initial.State is "ok" or "empty")
        {
            var activityHost = (IActivityHost)service;
            var expectedRbTruncated = false;
            try
            {
                await using var probeConn = activityHost.MonitorConnection(info.Id);
                await activityHost.OpenAsync(probeConn, CancellationToken.None).ConfigureAwait(false);
                await using var probeCmd = probeConn.CreateCommand();
                probeCmd.CommandText = DeadlockSql.Prologue
                    + "DECLARE @raw nvarchar(max), @doc xml, @found bit = 0;\n"
                    + "SELECT TOP (1) @raw = t.target_data, @found = 1\n"
                    + "FROM sys.dm_xe_sessions AS s\n"
                    + "JOIN sys.dm_xe_session_targets AS t ON t.event_session_address = s.address\n"
                    + "WHERE s.name = N'system_health'\n"
                    + "  AND t.target_name = N'ring_buffer'\n"
                    + "OPTION (MAXDOP 1);\n"
                    + "SET @doc = TRY_CAST(@raw AS xml);\n"
                    + "SELECT CONVERT(bit, CASE WHEN @doc IS NULL AND @raw IS NOT NULL THEN 1 ELSE 0 END) AS was_truncated,\n"
                    + "       CONVERT(bit, ISNULL(@doc.value('(/RingBufferTarget/@truncated)[1]', 'int'), 0)) AS output_truncated\n"
                    + "WHERE @found = 1\n"
                    + "OPTION (MAXDOP 1);";
                await using var probeReader = await probeCmd.ExecuteReaderAsync(CancellationToken.None).ConfigureAwait(false);
                if (await probeReader.ReadAsync(CancellationToken.None).ConfigureAwait(false))
                {
                    var wasTrunc = !probeReader.IsDBNull(0) && probeReader.GetBoolean(0);
                    var outTrunc = !probeReader.IsDBNull(1) && probeReader.GetBoolean(1);
                    expectedRbTruncated = wasTrunc || outTrunc;
                }
            }
            catch (SqlException ex) when (ex.Number == 9400)
            {
                expectedRbTruncated = true;
            }
            check((initial.RingBufferTruncated ?? false) == expectedRbTruncated,
                $"Deadlocks live: RingBufferTruncated ({initial.RingBufferTruncated ?? false}) matches /RingBufferTarget/@truncated ({expectedRbTruncated})");
        }

        if (initial.State == "ok" && initial.Entries.Count > 0)
        {
            var first = initial.Entries[0];
            var got = await Call<DeadlocksGetResult>("deadlocks.get", new DeadlocksGetArgs(Guid.NewGuid().ToString(), info.Id, first.Id, first.Source)).ConfigureAwait(false);
            var parsed = got.Xml is not null ? DeadlockXmlParser.ParseGraph(got.Xml) : null;
            check(got.State == "present" && got.Graph is null && parsed is { Processes.Count: > 0 },
                "Deadlocks live: deadlocks.get returns XML that parses into a deadlock graph");
        }

        if (initial.State == "unavailable")
        {
            Console.WriteLine("Deadlocks live scratch check skipped: system_health session is not active on this server.");
            return;
        }

        if (Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SCRATCH") != "1")
        {
            Console.WriteLine("Deadlocks scratch deadlock-provocation check skipped. Set VARIA_TEST_SQL_SCRATCH=1 to provoke a scratch deadlock.");
            return;
        }

        // 2. Provoke a deterministic 2-session deadlock in a marked scratch database and assert system_health returns it.
        var actionHost = (IActionHost)service;
        var suffix = DateTime.UtcNow.ToString("yyyyMMddHHmmss", CultureInfo.InvariantCulture) + "_" + Convert.ToHexString(RandomNumberGenerator.GetBytes(4)).ToLowerInvariant();
        var dbName = "VariaScratch_" + suffix + "_dl";
        var appMarker = "VariaDeadlockLive_" + suffix;

        string BuildConnStr(string database, string appName)
        {
            using var template = actionHost.Connection(info.Id);
            var b = new SqlConnectionStringBuilder(template.ConnectionString)
            {
                InitialCatalog = database,
                ApplicationName = appName,
                Pooling = false
            };
            return b.ConnectionString;
        }

        var masterConnStr = BuildConnStr("master", appMarker + "_setup");
        var createdDb = false;
        try
        {
            await using (var setup = new SqlConnection(masterConnStr))
            {
                await actionHost.OpenAsync(setup, CancellationToken.None).ConfigureAwait(false);
                await using (var cmd = setup.CreateCommand())
                {
                    cmd.CommandText = $"CREATE DATABASE [{dbName}]; ALTER DATABASE [{dbName}] SET RECOVERY SIMPLE;";
                    await cmd.ExecuteNonQueryAsync().ConfigureAwait(false);
                    createdDb = true;
                }
            }

            var dbConnStrA = BuildConnStr(dbName, appMarker + "_A");
            var dbConnStrB = BuildConnStr(dbName, appMarker + "_B");
            await using (var init = new SqlConnection(dbConnStrA))
            {
                await actionHost.OpenAsync(init, CancellationToken.None).ConfigureAwait(false);
                await using var cmd = init.CreateCommand();
                cmd.CommandText = """
                    EXEC sys.sp_addextendedproperty @name = N'varia.scratch', @value = 1;
                    CREATE TABLE dbo.DL_A (id int NOT NULL PRIMARY KEY, val int NOT NULL);
                    CREATE TABLE dbo.DL_B (id int NOT NULL PRIMARY KEY, val int NOT NULL);
                    INSERT INTO dbo.DL_A VALUES (1, 0);
                    INSERT INTO dbo.DL_B VALUES (1, 0);
                    """;
                await cmd.ExecuteNonQueryAsync().ConfigureAwait(false);
            }

            async Task<int> RunSideAsync(string connStr, string firstTable, string secondTable, TaskCompletionSource ownReady, Task peerReady)
            {
                try
                {
                    await using var conn = new SqlConnection(connStr);
                    await actionHost.OpenAsync(conn, CancellationToken.None).ConfigureAwait(false);
                    await using var tx = (SqlTransaction)await conn.BeginTransactionAsync().ConfigureAwait(false);
                    try
                    {
                        await using (var c1 = conn.CreateCommand())
                        {
                            c1.Transaction = tx;
                            c1.CommandTimeout = 15;
                            c1.CommandText = $"UPDATE dbo.{firstTable} SET val = val + 1 WHERE id = 1;";
                            await c1.ExecuteNonQueryAsync().ConfigureAwait(false);
                        }
                        ownReady.TrySetResult();
                        await peerReady.WaitAsync(TimeSpan.FromSeconds(10)).ConfigureAwait(false);
                        await using (var c2 = conn.CreateCommand())
                        {
                            c2.Transaction = tx;
                            c2.CommandTimeout = 15;
                            c2.CommandText = $"UPDATE dbo.{secondTable} SET val = val + 1 WHERE id = 1;";
                            await c2.ExecuteNonQueryAsync().ConfigureAwait(false);
                        }
                        await tx.CommitAsync().ConfigureAwait(false);
                        return 0;
                    }
                    catch (SqlException ex)
                    {
                        try { await tx.RollbackAsync().ConfigureAwait(false); } catch { /* Victim transaction already rolled back. */ }
                        return ex.Number;
                    }
                    catch (TimeoutException)
                    {
                        try { await tx.RollbackAsync().ConfigureAwait(false); } catch { /* Best-effort rollback on peer sync timeout. */ }
                        return -2;
                    }
                }
                finally
                {
                    ownReady.TrySetResult();
                }
            }

            // Provoke 10+ deterministic 2-session deadlocks so RingBuffer shredding is exercised with >= 10 matching
            // events (catches per-row TRY_CAST/.nodes() regressions that stay hidden with 0-1 deadlocks).
            const int targetDeadlocks = 10;
            const int maxAttempts = 14;
            var provokedCount = 0;
            var provokeWatch = Stopwatch.StartNew();
            for (var attempt = 0; attempt < maxAttempts && provokedCount < targetDeadlocks; attempt++)
            {
                var lockedA = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var lockedB = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var taskA = RunSideAsync(dbConnStrA, "DL_A", "DL_B", lockedA, lockedB.Task);
                var taskB = RunSideAsync(dbConnStrB, "DL_B", "DL_A", lockedB, lockedA.Task);
                var outcomes = await Task.WhenAll(taskA, taskB).ConfigureAwait(false);
                if (outcomes.Contains(1205)) provokedCount++;
            }
            Console.WriteLine($"Deadlocks live: provoked {provokedCount}/{targetDeadlocks} scratch deadlocks in {provokeWatch.ElapsedMilliseconds} ms");
            check(provokedCount >= targetDeadlocks, $"Deadlocks live: provoked {provokedCount} scratch deadlocks (expected >= {targetDeadlocks} SQL 1205 outcomes)");

            bool MatchesScratch(DeadlockListEntryDto e) =>
                (e.VictimApp?.Contains(appMarker, StringComparison.OrdinalIgnoreCase) ?? false)
                || string.Equals(e.Database, dbName, StringComparison.OrdinalIgnoreCase)
                || e.Summary.Contains(dbName, StringComparison.OrdinalIgnoreCase);

            // Poll deadlocks.list with early exit until XE delivers all 10 provoked deadlocks.
            // Allow up to 60 s to accommodate system_health's asynchronous buffer dispatch on quiet CI containers.
            List<DeadlockListEntryDto> matchedEntries = [];
            DeadlocksListResult? afterList = null;
            var pollWatch = Stopwatch.StartNew();
            while (pollWatch.Elapsed < TimeSpan.FromSeconds(60))
            {
                afterList = await Call<DeadlocksListResult>("deadlocks.list", new DeadlocksListArgs(Guid.NewGuid().ToString(), info.Id, 25)).ConfigureAwait(false);
                matchedEntries = afterList.Entries.Where(MatchesScratch).ToList();
                if (matchedEntries.Count >= targetDeadlocks) break;
                await Task.Delay(500).ConfigureAwait(false);
            }

            // Take a clean timed deadlocks.list measurement with >= 10 real deadlocks present and assert it stays well under ListBudgetMs (15 s).
            var timedList = await Call<DeadlocksListResult>("deadlocks.list", new DeadlocksListArgs(Guid.NewGuid().ToString(), info.Id, 25)).ConfigureAwait(false);
            var timedMatched = timedList.Entries.Where(MatchesScratch).ToList();
            var matchedEntry = timedMatched.FirstOrDefault() ?? matchedEntries.FirstOrDefault();
            Console.WriteLine($"Deadlocks live (10+ deadlocks): state={timedList.State} entries={timedList.Entries.Count} matched={timedMatched.Count} source={timedList.SourceUsed ?? "none"} truncated={timedList.Truncated ?? false} rbTruncated={timedList.RingBufferTruncated ?? false} elapsed={timedList.ElapsedMs} ms (arrived in {pollWatch.ElapsedMilliseconds} ms)");
            check(matchedEntries.Count >= targetDeadlocks && timedList.State == "ok",
                $"Deadlocks live: {matchedEntries.Count}/{targetDeadlocks} provoked deadlocks appeared in deadlocks.list from system_health");
            check(timedList.ElapsedMs < 10_000,
                $"Deadlocks live: deadlocks.list with {timedMatched.Count} deadlocks completed in {timedList.ElapsedMs} ms (< 10000 ms, well under 15 s ListBudgetMs)");

            if (matchedEntry is not null)
            {
                var fetched = await Call<DeadlocksGetResult>("deadlocks.get", new DeadlocksGetArgs(Guid.NewGuid().ToString(), info.Id, matchedEntry.Id, matchedEntry.Source)).ConfigureAwait(false);
                var graph = fetched.Xml is not null ? DeadlockXmlParser.ParseGraph(fetched.Xml) : null;
                check(fetched.State == "present"
                    && fetched.Graph is null
                    && graph is { Processes.Count: >= 2 }
                    && graph.Processes.Any(p => p.IsVictim),
                    "Deadlocks live: deadlocks.get returned provoked deadlock XML with >= 2 processes and a victim");
            }
        }
        finally
        {
            if (createdDb)
            {
                try
                {
                    await using var cleanup = new SqlConnection(masterConnStr);
                    await actionHost.OpenAsync(cleanup, CancellationToken.None).ConfigureAwait(false);
                    await using var cmd = cleanup.CreateCommand();
                    cmd.CommandText = $"IF DB_ID(N'{dbName}') IS NOT NULL BEGIN ALTER DATABASE [{dbName}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [{dbName}]; END";
                    await cmd.ExecuteNonQueryAsync().ConfigureAwait(false);
                }
                catch { /* Best-effort scratch DB cleanup. */ }
            }
        }
    }

    private static void ServiceWiringChecks(Action<bool, string> check, JsonSerializerOptions json)
    {
        using var service = new SqlService();
        check(SqlService.MethodNames.Contains("deadlocks.list")
            && SqlService.MethodNames.Contains("deadlocks.get")
            && service.LaneOf("deadlocks.list") == RequestLane.Live
            && service.LaneOf("deadlocks.get") == RequestLane.Live
            && !Providers.BothMethods.Contains("deadlocks.list")
            && !Providers.BothMethods.Contains("deadlocks.get")
            && !Providers.BigQueryMethods.Contains("deadlocks.list")
            && !Providers.BigQueryMethods.Contains("deadlocks.get"),
            "SqlService announces deadlocks.list and deadlocks.get on RequestLane.Live for SQL Server only");

        var notConnected = 0;
        try { service.DispatchAsync("deadlocks.list", JsonSerializer.SerializeToElement(new DeadlocksListArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString()), json), json).GetAwaiter().GetResult(); }
        catch (RequestException ex) when (ex.Code == "NOT_CONNECTED") { notConnected++; }
        try { service.DispatchAsync("deadlocks.get", JsonSerializer.SerializeToElement(new DeadlocksGetArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), "rb:deadbeef"), json), json).GetAwaiter().GetResult(); }
        catch (RequestException ex) when (ex.Code == "NOT_CONNECTED") { notConnected++; }
        check(notConnected == 2, "SqlService.DispatchAsync routes deadlocks.list and deadlocks.get to DeadlockReader");

        var invalid = 0;
        try { service.DispatchAsync("deadlocks.list", JsonSerializer.SerializeToElement(new DeadlocksListArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), 500), json), json).GetAwaiter().GetResult(); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { invalid++; }
        try { service.DispatchAsync("deadlocks.get", JsonSerializer.SerializeToElement(new DeadlocksGetArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), "bad\nid"), json), json).GetAwaiter().GetResult(); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { invalid++; }
        check(invalid == 2, "DeadlockReader rejects out-of-range limit and control characters in deadlockId");

        // Early-break command cancellation and pool teardown checks (#1772).
        var capCancels = 0;
        var capReader = new FakeDeadlockDataReader(
            [["row1"], ["row2"], ["row3"]],
            disposeError: CreateSqlException(0, "Operation cancelled by user."));
        var (capRows, capCancelled) = DeadlockReader.ReadBoundedRowsAsync(
            capReader, rowCap: 2, readBudget: null, () => capCancels++, CancellationToken.None).GetAwaiter().GetResult();
        check(capCancelled && capCancels == 1 && capReader.Disposed && capRows.Count == 2 && capReader.ValuesRead == 2,
            $"DeadlockReader.ReadBoundedRowsAsync cancels command before reading past rowCap and swallows cancel DisposeAsync error (cancelled={capCancelled}, cancels={capCancels}, rows={capRows.Count}, read={capReader.ValuesRead})");

        var budgetCancels = 0;
        var budgetReader = new FakeDeadlockDataReader(
            [[new string('a', 100)], [new string('b', 100)], [new string('c', 100)]]);
        var budget = new DeadlockReader.ReadCharBudget(150);
        var (budgetRows, budgetCancelled) = DeadlockReader.ReadBoundedRowsAsync(
            budgetReader, rowCap: 10, budget,
            () => { budgetCancels++; throw new ObjectDisposedException("SqlCommand"); },
            CancellationToken.None).GetAwaiter().GetResult();
        check(budgetCancelled && budgetCancels == 1 && budget.Exceeded && budgetReader.Disposed && budgetRows.Count == 1,
            $"DeadlockReader.ReadBoundedRowsAsync cancels command on readBudget overflow and swallows ObjectDisposedException (cancelled={budgetCancelled}, cancels={budgetCancels}, rows={budgetRows.Count})");

        var cleanReader = new FakeDeadlockDataReader([["only"]]);
        var cleanCancels = 0;
        var (cleanRows, cleanCancelled) = DeadlockReader.ReadBoundedRowsAsync(
            cleanReader, rowCap: 1, readBudget: null, () => cleanCancels++, CancellationToken.None).GetAwaiter().GetResult();
        check(!cleanCancelled && cleanCancels == 0 && cleanReader.Disposed && cleanRows.Count == 1,
            "DeadlockReader.ReadBoundedRowsAsync does not send spurious Cancel when exact rowCap rows reach EOF cleanly");

        using var liveHost = new SqlService();
        using var liveSvc = new LiveService((ILiveHost)liveHost, LiveCatalog.Current);
        var dlReader = new DeadlockReader(liveHost, liveSvc);
        using (var cancelCts = new CancellationTokenSource())
        {
            cancelCts.Cancel();
            var cancelledOpenConn = new SqlConnection("Data Source=offline;Pooling=true");
            dlReader.ReleaseConnectionAsync(cancelledOpenConn, opened: false, healthy: false, cancelCts.Token).GetAwaiter().GetResult();
            var clearsAfterCancelledOpen = dlReader.PoolClears;

            var unhealthyConn = new SqlConnection("Data Source=offline;Pooling=true");
            dlReader.ReleaseConnectionAsync(unhealthyConn, opened: true, healthy: false, CancellationToken.None).GetAwaiter().GetResult();
            var clearsAfterUnhealthy = dlReader.PoolClears;

            var healthyConn = new SqlConnection("Data Source=offline;Pooling=true");
            dlReader.ReleaseConnectionAsync(healthyConn, opened: true, healthy: true, CancellationToken.None).GetAwaiter().GetResult();
            var clearsAfterHealthy = dlReader.PoolClears;

            check(clearsAfterCancelledOpen == 0 && clearsAfterUnhealthy == 1 && clearsAfterHealthy == 1
                && cancelledOpenConn.ConnectionString.Length == 0 && unhealthyConn.ConnectionString.Length == 0 && healthyConn.ConnectionString.Length == 0,
                $"DeadlockReader.ReleaseConnectionAsync clears pool on unhealthy connection, skips ClearPool on cancelled unopened/healthy connections, and disposes all (clears={clearsAfterCancelledOpen}/{clearsAfterUnhealthy}/{clearsAfterHealthy})");
        }
    }

    private sealed class FakeDeadlockDataReader(object?[][] rows, Exception? disposeError = null) : System.Data.Common.DbDataReader
    {
        private int index = -1;
        public bool Disposed { get; private set; }
        public int ValuesRead { get; private set; }
        public override int FieldCount => rows.Length > 0 ? rows[0].Length : 0;
        public override bool HasRows => rows.Length > 0;
        public override bool IsClosed => Disposed;
        public override int RecordsAffected => -1;
        public override int Depth => 0;
        public override object this[int ordinal] => GetValue(ordinal);
        public override object this[string name] => throw new NotSupportedException();
        public override bool Read() => ++index < rows.Length;
        public override Task<bool> ReadAsync(CancellationToken cancellationToken) => Task.FromResult(Read());
        public override bool IsDBNull(int ordinal) => rows[index][ordinal] is null;
        public override Task<bool> IsDBNullAsync(int ordinal, CancellationToken cancellationToken) => Task.FromResult(IsDBNull(ordinal));
        public override object GetValue(int ordinal) { ValuesRead++; return rows[index][ordinal]!; }
        public override ValueTask DisposeAsync()
        {
            Disposed = true;
            if (disposeError is not null) return ValueTask.FromException(disposeError);
            return ValueTask.CompletedTask;
        }
        public override bool NextResult() => false;
        public override bool GetBoolean(int ordinal) => throw new NotSupportedException();
        public override byte GetByte(int ordinal) => throw new NotSupportedException();
        public override long GetBytes(int ordinal, long dataOffset, byte[]? buffer, int bufferOffset, int length) => throw new NotSupportedException();
        public override char GetChar(int ordinal) => throw new NotSupportedException();
        public override long GetChars(int ordinal, long dataOffset, char[]? buffer, int bufferOffset, int length) => throw new NotSupportedException();
        public override string GetDataTypeName(int ordinal) => "nvarchar";
        public override DateTime GetDateTime(int ordinal) => throw new NotSupportedException();
        public override decimal GetDecimal(int ordinal) => throw new NotSupportedException();
        public override double GetDouble(int ordinal) => throw new NotSupportedException();
        public override System.Collections.IEnumerator GetEnumerator() => throw new NotSupportedException();
        public override Type GetFieldType(int ordinal) => typeof(string);
        public override float GetFloat(int ordinal) => throw new NotSupportedException();
        public override Guid GetGuid(int ordinal) => throw new NotSupportedException();
        public override short GetInt16(int ordinal) => throw new NotSupportedException();
        public override int GetInt32(int ordinal) => throw new NotSupportedException();
        public override long GetInt64(int ordinal) => throw new NotSupportedException();
        public override string GetName(int ordinal) => "c" + ordinal;
        public override int GetOrdinal(string name) => throw new NotSupportedException();
        public override string GetString(int ordinal) => (string)GetValue(ordinal);
        public override int GetValues(object[] values) => throw new NotSupportedException();
    }

    private static SqlException CreateSqlException(int number, string message)
    {
        var ctor = typeof(SqlError).GetConstructors(BindingFlags.NonPublic | BindingFlags.Instance)
            .First(c => c.GetParameters().Length >= 8);
        var args = ctor.GetParameters().Select<ParameterInfo, object?>(p => p.Name switch
        {
            "infoNumber" => number,
            "errorState" => (byte)1,
            "errorClass" => (byte)16,
            "server" => "test-server",
            "errorMessage" => message,
            "procedure" => "",
            "lineNumber" => p.ParameterType == typeof(uint) ? (object)1u : 1,
            _ => p.ParameterType == typeof(uint) ? (object)0u : p.ParameterType == typeof(int) ? 0 : p.ParameterType.IsValueType ? Activator.CreateInstance(p.ParameterType) : null
        }).ToArray();
        var error = (SqlError)ctor.Invoke(args);
        var collection = (SqlErrorCollection)Activator.CreateInstance(typeof(SqlErrorCollection), nonPublic: true)!;
        typeof(SqlErrorCollection).GetMethod("Add", BindingFlags.NonPublic | BindingFlags.Instance)!.Invoke(collection, [error]);
        var create = typeof(SqlException).GetMethod("CreateException", BindingFlags.NonPublic | BindingFlags.Static, [typeof(SqlErrorCollection), typeof(string)])!;
        return (SqlException)create.Invoke(null, [collection, "16.0.0"])!;
    }

    private sealed class FakeActivityHost(string connectionId, ServerProfile profile) : IActivityHost, ILiveHost
    {
        private ServerProfile current = profile;
        private bool connected = true;
        public void SetProfile(ServerProfile next) => current = next;
        public void SetConnected(bool value) => connected = value;
        public bool TestHooks => false;
        public bool IsConnected(string id) => connected && id == connectionId;
        public string? ServerOf(string id) => connected && id == connectionId ? "server:SQL1" : null;
        public ServerProfile? Profile(string id) => connected && id == connectionId ? current : null;
        public ResultStore Store { get; } = new(1L << 20, 1L << 20);
        public SqlConnection PoolConnection(string id, string? database, string suffix) => throw new InvalidOperationException("Offline check must use TestReadAsync.");
        public SqlConnection MonitorConnection(string id) => throw new InvalidOperationException("Offline check must use TestReadAsync.");
        public SqlConnection KillConnection(string id) => throw new InvalidOperationException("Offline check must not open kill connection.");
        public Task OpenAsync(SqlConnection connection, CancellationToken token) => Task.CompletedTask;
        public IReadOnlyCollection<string> ApplicationNames() => ["Varia SQL Manager"];
    }
}
