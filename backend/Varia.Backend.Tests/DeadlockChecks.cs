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
/// salvage &amp; error 9400 fallback, Azure SQL DB (EngineEdition 5) gate, bounded latest .xel rollover read,
/// DeadlockSql template linting, complex multi-process XML parsing, and SqlService dispatch wiring.</summary>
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

        // Depth & oversize caps
        var deepXml = new string(' ', 0) + string.Concat(Enumerable.Repeat("<a>", 140)) + "<deadlock/>" + string.Concat(Enumerable.Repeat("</a>", 140));
        var rejectedDeep = false;
        try { DeadlockXmlParser.ParseGraph(deepXml); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { rejectedDeep = true; }
        var rejectedHuge = false;
        try { DeadlockXmlParser.ParseGraph(new string('a', DeadlockXmlParser.MaxXmlChars + 1)); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { rejectedHuge = true; }
        check(rejectedDeep && rejectedHuge, "DeadlockXmlParser rejects excessive nesting depth and > 4 MiB payloads");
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

        // 3. Ring buffer 4 MB truncation (TRY_CAST NULL + was_truncated=1) salvages complete events AND falls back to single rollover .xel file.
        host.SetProfile(new ServerProfile(16, "16.0.4105.2", 3, "dba", false, true, true, 16));
        var event1 = $"""<event name="xml_deadlock_report" timestamp="2026-12-13T10:15:01.500Z"><data name="xml_report"><value>{ComplexDeadlockXml}</value></data></event>""";
        var xelDeadlock = """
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
        var event2 = $"""<event name="xml_deadlock_report" timestamp="2026-12-13T10:12:00.000Z"><data name="xml_report"><value>{xelDeadlock}</value></data></event>""";
        var truncatedRing = "<RingBufferTarget>" + event1 + "<event name=\"xml_deadlock_report\" timestamp=\"2026-12-13T10:00:00Z\"><data><value><deadlock><truncated";
        var queriesSeen = new List<string>();
        string? seenXelParam = null;

        reader.TestReadAsync = (stmt, values, _) =>
        {
            queriesSeen.Add(stmt.Id);
            if (stmt.Id == "ringBuffer")
                return Task.FromResult(new List<object?[]> { new object?[] { null, true, truncatedRing } });
            if (stmt.Id == "eventFileTarget")
                return Task.FromResult(new List<object?[]> { new object?[] { """<EventFileTarget><File name="C:\SQL\Log\system_health_0_133700000.xel"/></EventFileTarget>""" } });
            if (stmt.Id == "xelFileList")
            {
                seenXelParam = values["@xel_file"] as string;
                return Task.FromResult(new List<object?[]>
                {
                    new object?[] { @"C:\SQL\Log\system_health_0_133700000.xel", 81920L, event2 }
                });
            }
            if (stmt.Id == "xelFileSingle")
            {
                return Task.FromResult(new List<object?[]>
                {
                    new object?[] { @"C:\SQL\Log\system_health_0_133700000.xel", 81920L, event2 }
                });
            }
            return Task.FromResult(new List<object?[]>());
        };

        var list = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId, 10), CancellationToken.None).ConfigureAwait(false);
        check(list.State == "ok"
            && list.RingBufferTruncated == true
            && list.SourceUsed == "both"
            && list.Entries.Count == 2
            && list.Entries[0].VictimSpid == 54
            && list.Entries[0].Source == "ring_buffer"
            && list.Entries[1].VictimSpid == 88
            && list.Entries[1].Source == "xel"
            && list.Entries[1].FileName == "system_health_0_133700000.xel"
            && list.Entries[1].FileOffset == 81920L
            && seenXelParam == @"C:\SQL\Log\system_health_0_133700000.xel"
            && queriesSeen.SequenceEqual(["ringBuffer", "eventFileTarget", "xelFileList"]),
            "DeadlockReader handles 4 MB ring_buffer truncation via salvage + bounded single-rollover .xel fallback");

        // 4. deadlocks.get serves cached entry immediately without SQL, and after Forget() falls back to direct bounded offset lookup for xel ids.
        var beforeGet = queriesSeen.Count;
        var cachedGet = await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, list.Entries[0].Id), CancellationToken.None).ConfigureAwait(false);
        check(cachedGet.State == "present"
            && cachedGet.Graph is { Processes.Count: 3, Resources.Count: 4 }
            && cachedGet.Xml is not null
            && queriesSeen.Count == beforeGet,
            "deadlocks.get returns cached deadlock XML and parsed graph without re-scanning SQL Server");

        reader.Forget(connId);
        var xelGet = await reader.GetAsync(new DeadlocksGetArgs(Guid.NewGuid().ToString(), connId, list.Entries[1].Id, "xel"), CancellationToken.None).ConfigureAwait(false);
        check(xelGet.State == "present"
            && xelGet.Source == "xel"
            && xelGet.Graph is { Processes.Count: 2, Resources.Count: 1 }
            && queriesSeen[^1] == "xelFileSingle",
            "deadlocks.get falls back to direct bounded offset lookup (xelFileSingle) when cache is cold");

        // 5. SQL error 9400 fallback triggers ringBufferRawFallback cleanly.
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

        // 6. Permission denied (SQL 297) maps to state=permissionDenied naming VIEW SERVER PERFORMANCE STATE on SQL 2022+.
        reader.TestReadAsync = (_, _, _) => throw CreateSqlException(297, "The user does not have permission to perform this action.");
        var denied = await reader.ListAsync(new DeadlocksListArgs(Guid.NewGuid().ToString(), connId), CancellationToken.None).ConfigureAwait(false);
        check(denied.State == "permissionDenied"
            && denied.Note is not null
            && denied.Note.Contains("VIEW SERVER PERFORMANCE STATE", StringComparison.Ordinal),
            "DeadlockReader maps SQL error 297 to permissionDenied with VIEW SERVER PERFORMANCE STATE on SQL Server 2022+");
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
        public void SetProfile(ServerProfile next) => current = next;
        public bool TestHooks => false;
        public bool IsConnected(string id) => id == connectionId;
        public string? ServerOf(string id) => id == connectionId ? "server:SQL1" : null;
        public ServerProfile? Profile(string id) => id == connectionId ? current : null;
        public ResultStore Store { get; } = new(1L << 20, 1L << 20);
        public SqlConnection PoolConnection(string id, string? database, string suffix) => throw new InvalidOperationException("Offline check must use TestReadAsync.");
        public SqlConnection MonitorConnection(string id) => throw new InvalidOperationException("Offline check must use TestReadAsync.");
        public SqlConnection KillConnection(string id) => throw new InvalidOperationException("Offline check must not open kill connection.");
        public Task OpenAsync(SqlConnection connection, CancellationToken token) => Task.CompletedTask;
        public IReadOnlyCollection<string> ApplicationNames() => ["Varia SQL Manager"];
    }
}
