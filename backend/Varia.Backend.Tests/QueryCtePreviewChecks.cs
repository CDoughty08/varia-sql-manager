using System.Text.Json;
using Varia.Backend.Language;

namespace Varia.Backend.Tests;

internal static class QueryCtePreviewChecks
{
    internal static async Task Run(Action<bool, string> check, SqlService service, string sqlId, string bqId, JsonSerializerOptions wire)
    {
        Task<object> Invoke(string method, object value) =>
            service.DispatchAsync(method, JsonSerializer.SerializeToElement(value, wire), wire);

        foreach (var (dialect, connectionId) in new[] { (Providers.SqlServer, sqlId), (Providers.BigQuery, bqId) })
        {
            var bq = dialect == Providers.BigQuery;
            var context = bq ? new LanguageContext(dialect, connectionId, Project: "varia-emulator") :
                new LanguageContext(dialect, connectionId, "One");
            async Task<QueryHintResult> Analyze(string text, bool connected = true, string[]? families = null)
            {
                var request = new QueryHintRequest(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), 1, text,
                    connected ? context : new(dialect), families ?? ["ctePreview"]);
                try { return (QueryHintResult)await Invoke("language.queryHints", request); }
                finally { await Invoke("language.close", new { request.DocumentId }); }
            }
            async Task<bool> Verified(string sql, int rows = 12) =>
                await Invoke("language.classifySafety", new { sql, dialect, connectionId, ctePreviewRows = rows, startLine = 1 })
                    is ClassifySafetyResult { VerifiedCteRead: true, ReadOnlySafe: true, Statements.Count: 1 };

            var alias = bq ? "`picked`" : "[picked]";
            var first = "base_cte AS (\r\n SELECT '🍐' AS fruit\r\n)";
            var middle = "bridge AS (SELECT fruit FROM (SELECT * FROM base_cte) AS nested_read)";
            var picked = $"{alias} AS (SELECT (SELECT fruit FROM bridge) AS fruit)";
            var clause = $"WITH {first}, unused AS (SELECT 999 AS secret), {middle}, {picked}";
            var write = "INSERT INTO changes ";
            var text = $"{(bq ? write : "")}{clause} {(bq ? "" : write)}SELECT * FROM {alias};";
            var result = await Analyze(text);
            check(result is { IsIncomplete: false, Items.Count: 0, CtePreviews: [_, _, _,
                { Name: "picked", VerifiedDependencies: true, Definitions.Length: 3 }] },
                $"{dialect} nested scalar and derived subqueries bind without a lineage request");
            string[] actions = bq ? ["run", "ctePreview"] : ["run", "ctePreview", "describeSchema"];
            check(await Analyze(text, families: actions) is
                { IsIncomplete: false, Items.Count: 0, Executions: [{ Kind: "insert", VerifiedRead: false }],
                    CtePreviews: [_, _, _, { Name: "picked", VerifiedDependencies: true }] },
                $"{dialect} a previewable dependency never promotes a write consumer to a read or a Describe candidate");
            var anchor = result.CtePreviews![^1];
            var parts = anchor.Definitions.Select(d => text[d.Start..d.End]).ToArray();
            check(parts.SequenceEqual([first, middle, picked]) && text[anchor.Identifier.Start..anchor.Identifier.End] == alias &&
                text[anchor.Span.Start..anchor.Span.End] == picked && text[anchor.Statement.Start..anchor.Statement.End].Contains(write),
                $"{dialect} copy only exact dependency slices, without writes or unrelated definitions");

            var suffix = bq ? "SELECT * FROM `picked` LIMIT 12;" : "SELECT TOP (12) * FROM [picked];";
            var generated = "WITH\n" + string.Join(",\n", parts) + "\n" + suffix;
            check(await Verified(generated) && !await Verified(generated, 11) &&
                await Invoke("language.classifySafety", new { sql = generated, dialect, connectionId }) is ClassifySafetyResult { VerifiedCteRead: null },
                $"{dialect} explicit provider reparse verifies only matching previews, preserving ordinary safety");
            var maximum = generated.Replace(bq ? "LIMIT 12;" : "TOP (12)", bq ? "LIMIT 1000;" : "TOP (1000)");
            check(await Verified(maximum, 1_000) && !await Verified(maximum, 999),
                $"{dialect} only the exact outer limit is proven even at the largest permitted preview");
            var direct = generated.Replace("SELECT fruit FROM bridge", "SELECT b.fruit FROM bridge AS b");
            check(await Verified(direct) &&
                await Analyze(direct) is { CtePreviews: [_, _, { VerifiedDependencies: true }] },
                $"{dialect} an exact local alias remains a proven input");
            foreach (var uncertain in new[] {
                generated.Replace("'🍐'", "session_value"),
                generated.Replace("SELECT fruit FROM bridge", "SELECT missing FROM bridge"),
                generated.Replace("SELECT fruit FROM bridge", "SELECT fruit FROM bridge WHERE missing = 1"),
                generated.Replace("SELECT fruit FROM bridge", "SELECT bridge.fruit FROM bridge AS b"),
                generated.Replace("SELECT fruit FROM bridge", "SELECT b.missing FROM bridge AS b"),
                generated.Replace("SELECT fruit FROM bridge", "SELECT fruit FROM bridge AS b JOIN base_cte AS f ON b.fruit = f.fruit"),
                generated.Replace("'🍐' AS fruit", "'🍐' AS fruit, '🍎' AS fruit")
            })
                check(await Analyze(uncertain) is { CtePreviews: [_, _, { VerifiedDependencies: false }] } &&
                    !await Verified(uncertain), $"{dialect} unresolved or ambiguous column names are inspection only");
            if (bq)
            {
                var hidden = generated.Replace("AS fruit\r\n)", "AS `CURRENT_DATE`\r\n)")
                    .Replace("SELECT fruit FROM (SELECT", "SELECT CURRENT_DATE AS fruit FROM (SELECT");
                check(!await Verified(hidden), "A niladic GoogleSQL function does not bind to a same-named local output");
            }
            else
            {
                var collated = "WITH\nbase_cte AS (SELECT 'x' AS n),\n[picked] AS (SELECT n COLLATE Latin1_General_CI_AS FROM base_cte)\n" + suffix;
                check(await Analyze(collated) is { CtePreviews: [_, { VerifiedDependencies: false }] } && !await Verified(collated),
                    "COLLATE does not name a CTE output for either preview check");
                foreach (var named in new[] { collated.Replace("CI_AS FROM", "CI_AS AS n FROM"), collated.Replace("[picked] AS", "[picked](n) AS") })
                    check(await Analyze(named) is { CtePreviews: [_, { VerifiedDependencies: true }] } && await Verified(named),
                        "a projection alias or CTE column list explicitly names the collated result");
                foreach (var consumer in new[] {
                    "DELETE FROM changes WHERE fruit IN (SELECT fruit FROM [picked]);",
                    "UPDATE changes SET fruit = (SELECT fruit FROM [picked]);"
                })
                {
                    var writeSource = clause + " " + consumer;
                    var plan = await Analyze(writeSource);
                    check(plan.CtePreviews is [_, _, _, { VerifiedDependencies: true } selected] &&
                        selected.Definitions.Select(d => writeSource[d.Start..d.End]).SequenceEqual(parts),
                        "SQL Server write consumers cannot enter the generated read");
                }
            }
            foreach (var altered in new[] {
                generated + " DELETE FROM changes;", generated + " SELECT 2;", generated + "\n-- trailing material",
                generated.Replace(suffix, "SELECT * FROM picked; -- " + suffix),
                generated.Replace(first, "base_cte AS (SELECT fruit FROM remote_table)"),
                generated.Replace("FROM bridge", "FROM remote_table"),
                generated.Replace("FROM bridge", "FROM picked"),
                generated.Replace("SELECT fruit FROM bridge", "SELECT unsafe_call(fruit) FROM bridge"),
                generated.Replace("FROM bridge", "FROM " + (bq ? "`project.ds.table`" : "dbo.ExternalSource")),
                generated.Replace("FROM bridge", "FROM " + (bq ? "_SESSION.temp" : "#temp")),
                generated.Replace("'🍐'", "@local"),
                generated.Replace("WITH\n", "WITH\nunused AS (SELECT 1 AS x),\n"),
                generated.Replace(suffix, bq ? "SELECT * FROM `picked` LIMIT 12 OFFSET 3;" : "SELECT TOP (12) PERCENT * FROM [picked];")
            })
                check(!await Verified(altered), $"{dialect} no proof for changed wrapper, unsafe expressions or non-local reads");

            const string local = "WITH c AS (SELECT 1 AS n) SELECT n FROM c;";
            if (bq)
            {
                check(await Analyze("#legacySQL\nSELECT 1;", families: ["run", "outputType"]) is
                    { Reasons: ["unsupported"], Items.Count: 0, Executions: null } &&
                    await Analyze("-- report\r\n#LegacySQL\r\n" + local, families: actions) is
                    { Reasons: ["unsupported"], Executions: null, CtePreviews: null } &&
                    await Analyze("-- report\r\n\uFEFF#LegacySQL\r\n" + local, families: actions) is
                    { Reasons: ["unsupported"], Executions: null, CtePreviews: null },
                    "GoogleSQL statement actions cannot drop a leading legacy SQL directive");
                check(await Analyze("#standardSQL\n" + local, families: actions) is
                    { Executions: [{ Kind: "select" }], CtePreviews: [{ VerifiedDependencies: true }] } &&
                    await Analyze("\uFEFF#standardSQL\n" + local, families: actions) is
                    { Executions: [{ Kind: "select" }], CtePreviews: [{ VerifiedDependencies: true }] } &&
                    await Analyze("SELECT '#legacySQL';", families: actions) is
                    { Executions: [{ VerifiedRead: true }] },
                    "standard SQL and quoted directive text preserve GoogleSQL actions");
            }
            check(await Analyze(local, families: actions) is
                { IsIncomplete: false, Items.Count: 0, Executions: [{ Kind: "select", VerifiedRead: false }],
                    CtePreviews: [{ VerifiedDependencies: true }] } &&
                await Analyze(local, false, actions) is
                { Items.Count: 0, Executions: null, CtePreviews: [{ VerifiedDependencies: false }] },
                $"{dialect} a generated read needs independent verification and disconnected analysis cannot offer Run");
            if (!bq)
                check(await Analyze("SELECT 1", families: actions) is
                    { IsIncomplete: false, Items: [{ DescribeCandidate: true }, { Ordinal: 1 }],
                        Executions: [{ VerifiedRead: true }], CtePreviews: null },
                    "a preview request preserves the independent SQL Server Describe and Run actions");
            check(await Analyze(local, false) is { CtePreviews: [{ VerifiedDependencies: false }] } &&
                await Analyze(local, families: ["outputType"]) is { CtePreviews: null } &&
                await Analyze(local, families: ["outputType", "lineage", "ctePreview"]) is { CtePreviews: [{ VerifiedDependencies: true }] },
                $"{dialect} CTE previews are opt-in and disconnected previews are for inspection only");
            const string mixed = "WITH c AS (SELECT 1 AS n) SELECT p.n, p.* FROM c p";
            var reviewed = await Analyze(mixed, families: ["run", "ctePreview", "cteSchema", "cteReferences", "starCount", "trace"]);
            var owner = reviewed.Items.Single(i => i.DeclarationKind == "cte");
            check(reviewed is { Executions: [{ VerifiedRead: false }], CtePreviews: [{ VerifiedDependencies: true } preview] } &&
                preview.Identifier == owner.Identifier && owner is { ColumnsComplete: true, ReferencesComplete: true } &&
                reviewed.Items.Count(i => i.DefinitionId == owner.Id && i.Usage == "read") == 1 &&
                reviewed.Items.Any(i => i is { Kind: "star", Source: not null }) &&
                reviewed.Items.Any(i => i.Scope == owner.Id && i.Type?.Value?.Base == (bq ? "INT64" : "int")) &&
                reviewed.Edges.Any(e => e.Kind == "contributes"),
                $"{dialect} review preserves schema, wildcard, trace and exactly one reference without certifying the outer read");
            foreach (var prefix in new[] { "DELETE FROM changes; ", "SELECT 1; ", bq ? "DECLARE n INT64; " : "DECLARE @n int; " })
                check(await Analyze(prefix + local) is { CtePreviews: [{ VerifiedDependencies: false }] },
                    $"{dialect} preceding statements are never copied or trusted");
            check(await Analyze(local + "DELETE FROM changes;") is { CtePreviews: [{ VerifiedDependencies: false }] } &&
                await Analyze(local.Replace("1 AS n", "(SELECT n FROM other) AS n")) is { CtePreviews: [{ VerifiedDependencies: false }] },
                $"{dialect} adjacent writes and nested non-local reads restrict previews to inspection");

            foreach (var unsafeSql in new[] { "", "WITH x AS () SELECT 1", "WITH x AS (SELECT 1 AS n)",
                "WITH x AS (SELECT * FROM x) SELECT * FROM x;",
                "WITH a AS (SELECT 1 AS x), A AS (SELECT 2 AS x) SELECT * FROM A;",
                local.Replace("1 AS n", "@n AS n"), local.Replace("1 AS n", "'" + new string('a', 66_000) + "' AS n"),
                bq ? "WITH RECURSIVE x AS (SELECT 1) SELECT * FROM x;" : local.Replace("1 AS n", "NEXT VALUE FOR dbo.counter AS n"),
                bq ? local.Replace("1 AS n", "? AS n") : "WITH x AS (SELECT * FROM OPENQUERY(linked, 'select 1')) SELECT * FROM x;"
            })
                check((await Analyze(unsafeSql)).CtePreviews is null, $"{dialect} omit invalid, recursive, unbound or clipped definitions");
            var wide = string.Join(", ", Enumerable.Range(1, 33).Select(i => $"c{i} AS (SELECT 1 AS n)"));
            check((await Analyze($"WITH {wide} SELECT * FROM c1;")).Reasons.Contains("budget"),
                $"{dialect} no partial dependency closure beyond the definition cap");

            foreach (var bad in new object[] {
                new { sql = generated, dialect, connectionId, ctePreviewRows = 0 },
                new { sql = generated, dialect, connectionId, ctePreviewRows = 1_001 },
                new { sql = generated, dialect, connectionId, ctePreviewRows = "12" },
                new { sql = generated, dialect, connectionId, ctePreviewRows = 12, startLine = 2 },
                new { sql = generated, dialect, connectionId, ctePreviewRows = 12, allowDeclareInReadOnly = true },
                new { sql = generated, dialect, connectionId, ctePreviewRows = 12, extra = true },
                new { sql = generated, dialect, ctePreviewRows = 12 },
                new { sql = new string('x', 65_537), dialect, connectionId, ctePreviewRows = 12 }
            })
            {
                try { await Invoke("language.classifySafety", bad); check(false, $"{dialect} reject invalid CTE safety request"); }
                catch (RequestException error) { check(error.Code == "INVALID_PARAMS", $"{dialect} strict preview safety contract"); }
            }
        }
    }
}
