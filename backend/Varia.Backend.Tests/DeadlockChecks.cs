using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using Microsoft.Data.SqlClient;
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
/// CROSS APPLY single TRY_CAST + canonical deduplication (M4), and SqlService dispatch wiring.</summary>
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

        // M4 & H2 & H1 SQL shape assertions
        check(DeadlockSql.RingBuffer.Text.Contains("CROSS APPLY (VALUES (TRY_CAST(t.target_data AS xml))) AS x(doc)", StringComparison.Ordinal)
            && DeadlockSql.RingBuffer.Text.Contains("LEFT(CONVERT(nvarchar(max), x.doc), @max_chars)", StringComparison.Ordinal)
            && DeadlockSql.RingBuffer.Text.Contains("CASE WHEN x.doc IS NULL THEN LEFT(t.target_data, @max_chars) END", StringComparison.Ordinal)
            && DeadlockSql.XelFileList.Text.Contains("ORDER BY f.file_offset DESC", StringComparison.Ordinal)
            && DeadlockSql.XelFileSingle.Text.Contains("SELECT TOP (16)", StringComparison.Ordinal),
            "DeadlockSql uses single CROSS APPLY TRY_CAST (M4), newest-first XelFileList (H2), and TOP (16) XelFileSingle (H1)");

        // Negative lint checks
        var badRawCast = DeadlockSql.RingBuffer with { Text = DeadlockSql.RingBuffer.Text.Replace("TRY_CAST(t.target_data AS xml)", "CAST(t.target_data AS xml)", StringComparison.Ordinal) };
        var badWildcard = DeadlockSql.XelFileList with { Text = DeadlockSql.XelFileList.Text.Replace("@xel_file", "N'system_health*.xel'", StringComparison.Ordinal) };
        var badNoMaxdop = DeadlockSql.XelFileList with { Text = DeadlockSql.XelFileList.Text.Replace("OPTION (MAXDOP 1);", ";", StringComparison.Ordinal) };
        var badDml = DeadlockSql.EventFileTarget with { Text = DeadlockSql.EventFileTarget.Text + "\n-- DROP TABLE x\nDROP TABLE x;" };
        var bad2017Col = DeadlockSql.XelFileList with { Text = DeadlockSql.XelFileList.Text.Replace("f.file_offset", "f.timestamp_utc", StringComparison.Ordinal) };

        check(DeadlockSql.Lint(badRawCast).Any(p => p.Contains("TRY_CAST", StringComparison.Ordinal))
            && DeadlockSql.Lint(badWildcard).Any(p => p.Contains("*.xel", StringComparison.Ordinal))
            && DeadlockSql.Lint(badNoMaxdop).Any(p => p.Contains("MAXDOP 1", StringComparison.Ordinal))
            && DeadlockSql.Lint(badDml).Any(p => p.Contains("DML/DDL", StringComparison.Ordinal))
            && DeadlockSql.Lint(bad2017Col).Any(p => p.Contains("timestamp_utc", StringComparison.Ordinal)),
            "DeadlockSql.Lint rejects raw CAST AS xml, wildcard *.xel scans, missing MAXDOP 1, DML/DDL, and SQL 2017+ timestamp_utc");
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
            && DeadlockXmlParser.ExtractRingBufferEvents("""<!DOCTYPE x><RingBufferTarget/>""", false, 10).Count == 0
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
        var rejectedHugeRing = DeadlockXmlParser.ExtractRingBufferEvents(new string('a', DeadlockXmlParser.MaxXmlChars + 1), true, 10).Count == 0;
        check(rejectedDeep && rejectedNestedDeep && rejectedHuge && rejectedHugeRing,
            "DeadlockXmlParser rejects excessive nesting depth (outer & nested) and > 4 MiB payloads (M1)");

        // Round 2 H2 / M1: Strictly O(N) ring_buffer salvage resists O(N^2) on 20,000 unclosed <event> tags before a trailing </event>,
        // and preserves valid events containing <event_data>/<event_log> substrings.
        var redosPayload = string.Concat(Enumerable.Repeat("""<event name="xml_deadlock_report" timestamp="2026-12-13T10:00:00Z"><data name="xml_report"><value>""", 20_000)) + "</event>";
        var sw = Stopwatch.StartNew();
        var redosResult = DeadlockXmlParser.ExtractRingBufferEvents(redosPayload, allowTruncatedSalvage: true, maxEvents: 10);
        sw.Stop();
        var eventWithEventDataTag = """<RingBufferTarget><event name="xml_deadlock_report" timestamp="2026-12-13T12:00:00Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="p1"/></victim-list><process-list><process id="p1" spid="77"><inputbuf>SELECT * FROM &lt;event_data&gt; -- <event_log/></inputbuf></process></process-list><resource-list/></deadlock></value></data></event><truncated""";
        var salvagedWithEventData = DeadlockXmlParser.ExtractRingBufferEvents(eventWithEventDataTag, allowTruncatedSalvage: true, maxEvents: 10);
        check(redosResult.Count == 0 && sw.ElapsedMilliseconds < 250 && salvagedWithEventData.Count == 1,
            "Round 2 H2: ScanCompleteDeadlockEvents is strictly O(N) with trailing </event> (20k repeats in <250ms) and preserves events containing <event_data>/<event_log>");

        // Round 2 H1: Compact zero-whitespace adjacent </event><event> blocks must NOT skip every even event after ReadOuterXml(),
        // and non-truncated ring_buffer must retain the newest maxEvents deadlocks newest-first.
        var compactAdjacent = "<RingBufferTarget>"
            + string.Concat(Enumerable.Range(1, 5).Select(i =>
                $"""<event name="xml_deadlock_report" timestamp="2026-12-13T10:0{i}:00Z"><data name="xml_report"><value><deadlock><victim-list><victimProcess id="p{i}"/></victim-list><process-list><process id="p{i}" spid="{50 + i}"/></process-list><resource-list/></deadlock></value></data></event>"""))
            + "</RingBufferTarget>";
        var allFive = DeadlockXmlParser.ExtractRingBufferEvents(compactAdjacent, allowTruncatedSalvage: false, maxEvents: 10);
        var newestTwoRing = DeadlockXmlParser.ExtractRingBufferEvents(compactAdjacent, allowTruncatedSalvage: false, maxEvents: 2);
        check(allFive.Count == 5
            && newestTwoRing.Count == 2
            && newestTwoRing[0].TimestampUtc == "2026-12-13T10:05:00Z"
            && newestTwoRing[1].TimestampUtc == "2026-12-13T10:04:00Z",
            "Round 2 H1: ExtractRingBufferEvents parses all adjacent zero-whitespace </event><event> blocks without skipping and keeps the newest maxEvents");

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
                return Task.FromResult(new List<object?[]> { new object?[] { null, true, truncatedRing } });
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

        // 4. H1: After Forget(), cold deadlocks.get for BOTH events sharing file_offset=81920 passes DBNull @initial_offset and disambiguates by hash!
        var beforeGet = queriesSeen.Count;
        var cachedGet = await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, entry1!.Id), CancellationToken.None).ConfigureAwait(false);
        check(cachedGet.State == "present"
            && cachedGet.Graph is { Processes.Count: 3, Resources.Count: 4 }
            && cachedGet.Xml is not null
            && queriesSeen.Count == beforeGet,
            "deadlocks.get returns cached deadlock XML and parsed graph without re-scanning SQL Server");

        reader.Forget(connId);
        var coldGetB = await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, entryB!.Id, "xel"), CancellationToken.None).ConfigureAwait(false);
        var coldGetA = await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, entryA!.Id, "xel"), CancellationToken.None).ConfigureAwait(false);
        var coldMiss = await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, "xel:81920:0000000000000000", "xel"), CancellationToken.None).ConfigureAwait(false);
        check(coldGetB.State == "present"
            && coldGetB.Graph?.Processes.FirstOrDefault(p => p.IsVictim)?.Spid == 95
            && coldGetA.State == "present"
            && coldGetA.Graph?.Processes.FirstOrDefault(p => p.IsVictim)?.Spid == 88
            && coldMiss.State == "notFound"
            && queriesSeen[^1] == "xelFileSingle",
            "H1: cold deadlocks.get works under exclusive fn_xe_file_target_read_file offset semantics and disambiguates multiple events sharing one file_offset by hash");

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
                return Task.FromResult(new List<object?[]> { new object?[] { "<RingBufferTarget>" + event1 + "</RingBufferTarget>", false, null } });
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
