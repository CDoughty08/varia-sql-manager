using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Varia.Backend.Explorer;
using Varia.Backend.Protocol;

namespace Varia.Backend.Tests;

/// <summary>Offline explorer.peek checks: the catalogue's peek block, every kind's batch for every band against the lint and
/// the catalogue's column order, request validation before the connection, the words made from codes, and the service's
/// failure values with a fake host.</summary>
internal static partial class PeekChecks
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
        UnmappedMemberHandling = System.Text.Json.Serialization.JsonUnmappedMemberHandling.Disallow
    };

    [GeneratedRegex(@" AS \[([A-Za-z]+)\]")]
    private static partial Regex Alias();

    public static async Task RunAsync(Action<bool, string> check)
    {
        Catalog(check);
        Sql(check);
        Words(check);
        await RequestsAsync(check);
        await LiveFixturesAsync(check);
    }

    /// <summary>The live Peek checks' fixtures against fake servers, since every CI server compares database names without case
    /// and has a local name: one that compares by case (a CREATE VIEW naming the database in another case fails its batch) and
    /// whose @@SERVERNAME is NULL makes every fixture but VC and PL, and never sends either; one that can make both gets each
    /// in a script of its own, so neither can stop the main batch.</summary>
    private static async Task LiveFixturesAsync(Action<bool, string> check)
    {
        const string database = "VariaScratch_20261108000000_abcdef12";
        const string recased = "vARIAsCRATCH_20261108000000_ABCDEF12";
        foreach (var (caseless, named) in new[] { (false, false), (true, true) })
        {
            var sent = new List<(string Script, string Database)>();
            Task<SqlRun> Fake(string script, string db)
            {
                sent.Add((script, db));
                string? scalar = script.Contains("DB_ID(", StringComparison.Ordinal) ? (caseless ? "1" : "0")
                    : script.Contains("@@SERVERNAME IS NULL", StringComparison.Ordinal) ? (named ? "1" : "0") : null;
                var failed = !caseless && db == database && script.Contains("[" + recased + "]", StringComparison.Ordinal);
                return Task.FromResult(new SqlRun(failed ? "failed" : "completed", failed ? "Database '" + recased + "' does not exist." : null,
                    scalar is null ? [] : [[[scalar]]]));
            }
            var (created, probedCaseless, probedNamed) = await PeekLiveChecks.CreateFixturesAsync(database, Fake);
            var made = sent.Where(item => item.Database == database).Select(item => item.Script).ToList();
            var view = made.Where(script => script.Contains("[" + recased + "]", StringComparison.Ordinal)).ToList();
            var loopback = made.Where(script => script.Contains("@@SERVERNAME", StringComparison.Ordinal)).ToList();
            bool Alone(List<string> scripts) => scripts is [var only] && !only.Contains("\nGO\n", StringComparison.Ordinal) && !only.Contains("[Blob]", StringComparison.Ordinal);
            check(created.Status == "completed" && probedCaseless == caseless && probedNamed == named && made.Any(script => script.Contains("CREATE TABLE [Peek]]'Ü].[Blob]", StringComparison.Ordinal))
                && (caseless ? Alone(view) : view.Count == 0) && (named ? Alone(loopback) : loopback.Count == 0),
                "Peek's live fixtures on a server that " + (caseless ? "compares database names without case and has a local name" : "compares database names by case and has no local name")
                + " are made, with " + (caseless ? "VC and PL each in a script of its own" : "neither VC nor PL attempted") + ": " + created.Error);
        }
    }

    private static void Catalog(Action<bool, string> check)
    {
        var peek = ExplorerCatalog.Current.Peek;
        check(peek.Kinds.Keys.Order(StringComparer.Ordinal).SequenceEqual(["constraint", "database", "databaseTrigger", "function", "index", "key", "login", "procedure", "sequence", "serverTrigger", "synonym",
                "table", "tableType", "trigger", "type", "view"]) && peek.DefinitionPageChars == 1_000_000 && peek.DefinitionMaxChars == 134_217_728 && peek.BudgetMs == 15_000
            && peek.Kinds.Values.Where(kind => kind.Module).Select(kind => kind.Kind).Order(StringComparer.Ordinal).SequenceEqual(["databaseTrigger", "function", "procedure", "serverTrigger", "trigger", "view"]),
            "the catalogue's peek block lists its kinds, the modules and triggers with their text and the rest scripted, with its limits");
        check(peek.Kinds.Values.Where(kind => !kind.Dependencies).Select(kind => kind.Kind).Order(StringComparer.Ordinal).SequenceEqual(["constraint", "database", "databaseTrigger", "index", "key", "login", "serverTrigger"])
            && peek.Kinds["table"].ListSpecs.Select(list => list.Id).SequenceEqual(["columns", "tableObjects"])
            && peek.Kinds["key"].ListSpecs is [{ Id: "keyColumns" }] && peek.Kinds["constraint"].ListSpecs.Count == 0
            && peek.Kinds["login"].ListSpecs.Select(list => list.Id).SequenceEqual(["serverRoles", "userMapping"]) && peek.Kinds["index"].ListSpecs is [{ Id: "indexColumns" }]
            && peek.Kinds["database"].ListSpecs is [{ Id: "files" }] && peek.Kinds["trigger"].ListSpecs is [{ Id: "events" }] && peek.Kinds["synonym"].ListSpecs.Count == 0
            && peek.Kinds["index"].OptionalGroup == "usage" && peek.Kinds["index"].Facts.Where(fact => fact.Optional).Select(fact => fact.Id).First() == "userSeeks"
            && peek.Kinds.Values.Count(kind => kind.OptionalGroup is not null) == 1 && peek.ListRows == 1024 && peek.MappingDatabases == 256,
            "each peek kind declares its tabs: no dependencies for a database, a login, an index, a key, a constraint or a DDL trigger, its lists, and an index's usage as its one optional group");
        check(peek.Dependencies == 200 && peek.DependencyLevel == 500, "Peek lists 200 dependencies each way, and a level of View Dependencies' tree 500");
        // Preview Rows runs Select Top Rows' script through query.execute: the catalogue gives the backend no rows of its own to read.
        JsonObject embedded;
        using (var stream = typeof(ExplorerCatalog).Assembly.GetManifestResourceStream("Varia.Backend.Explorer.explorer-catalog.json")!) embedded = JsonNode.Parse(stream)!["peek"]!.AsObject();
        check(embedded.Select(item => item.Key).Order(StringComparer.Ordinal).SequenceEqual(["budgetMs", "definitionMaxChars", "definitionPageChars", "dependencies", "dependencyLevel", "kinds", "listRows", "mappingDatabases"])
            && embedded["kinds"]!.AsArray().All(kind => kind!.AsObject().Select(item => item.Key).Order(StringComparer.Ordinal).SequenceEqual(["definition", "dependencies", "facts", "kind", "lists", "optionalGroup"])),
            "the catalogue's peek block holds kinds, the definition's page and longest length, the budget, the dependencies and the lists' limits, and nothing for rows: " + embedded.ToJsonString());
        var table = peek.Kinds["table"];
        check(table.Facts.Select(fact => fact.Id).Take(4).SequenceEqual(["schema", "created", "modified", "systemObject"]) && table.Facts.Single(fact => fact.Id == "temporal").Since == 13
            && table.Facts.Single(fact => fact.Id == "ledger").Since == 16 && table.FactsFor(12).All(fact => fact.Since is null) && table.FactsFor(16).Count == table.Facts.Count
            && table.Facts.Single(fact => fact.Id == "rowCount").Format == "count" && table.Facts.Single(fact => fact.Id == "dataSpace").Format == "kb",
            "peek facts keep their catalogue order, formats and bands; a band leaves out the facts newer than it");

        var malformed = new (string Name, Action<JsonObject> Change)[]
        {
            ("no peek block", json => json.Remove("peek")),
            ("a fact id that is not a plain word", json => Fact(json, "table", 0)["id"] = "row count]"),
            ("a repeated fact id", json => Fact(json, "view", 1)["id"] = "schema"),
            ("a fact named definition", json => Fact(json, "view", 1)["id"] = "definition"),
            ("an unknown format", json => Fact(json, "view", 0)["format"] = "money"),
            ("a band past the catalogue's", json => Fact(json, "view", 0)["since"] = 18),
            ("an unknown definition source", json => Kind(json, "view")["definition"] = "file"),
            ("a kind of a scope Peek does not read", json => Kind(json, "view")["kind"] = "ssisFolder"),
            ("an optional fact before a fact always read", json => Fact(json, "view", 0)["optional"] = true),
            ("optional facts without their group", json => Kind(json, "index")["optionalGroup"] = null),
            ("a list column with a band", json => Kind(json, "index")["lists"]!.AsArray()[0]!["columns"]!.AsArray()[0]!["since"] = 15),
            ("a list column of an unknown format", json => Kind(json, "login")["lists"]!.AsArray()[0]!["columns"]!.AsArray()[0]!["format"] = "money"),
            ("a repeated list", json => Kind(json, "login")["lists"]!.AsArray()[1]!["id"] = "serverRoles"),
            ("User mapping before another list", json => { var lists = Kind(json, "login")["lists"]!.AsArray(); var mapping = lists[1]!; lists.RemoveAt(1); lists.Insert(0, mapping); }),
            ("no list rows", json => json["peek"]!["listRows"] = 0),
            ("a kind twice", json => Kind(json, "view")["kind"] = "table"),
            ("a definition page of zero", json => json["peek"]!["definitionPageChars"] = 0),
            ("a definition page past 4M code units", json => json["peek"]!["definitionPageChars"] = 4_000_001),
            ("a longest definition below its page", json => json["peek"]!["definitionMaxChars"] = 999_999),
            ("no dependencies", json => json["peek"]!["dependencies"] = 0)
        };
        var accepted = new List<string>();
        foreach (var (name, change) in malformed)
        {
            try { ExplorerChecks.Variant(change); accepted.Add(name); }
            catch (InvalidOperationException) { }
        }
        check(accepted.Count == 0, "a malformed peek block fails the catalogue's parse: " + string.Join(", ", accepted));
    }

    private static JsonObject Kind(JsonObject json, string kind) => json["peek"]!["kinds"]!.AsArray().Single(item => (string?)item!["kind"] == kind)!.AsObject();
    private static JsonObject Fact(JsonObject json, string kind, int index) => Kind(json, kind)["facts"]!.AsArray()[index]!.AsObject();

    private static void Sql(Action<bool, string> check)
    {
        var peek = ExplorerCatalog.Current.Peek;
        var problems = new List<string>();
        var renders = 0;
        foreach (var cloud in new[] { false, true })
        foreach (var (spec, parent) in Variants(peek))
            for (var band = ExplorerCatalog.MinBand; band <= ExplorerCatalog.MaxBand; band++)
            {
                var render = new SqlRender(band);
                var batch = PeekSql.Render(spec, render, peek.DefinitionPageChars, parent, cloud);
                var name = spec.Kind + (parent is null ? "" : " of a " + parent) + " " + band + (cloud ? " (cloud)" : "");
                // A cloud server has no sys.master_files; its database reads no files.
                if (cloud && batch.Text.Contains("master_files", StringComparison.Ordinal)) problems.Add(name + ": it reads sys.master_files");
                var noFiles = cloud && spec.Kind == "database" ? 1 : 0;
                renders++;
                // Only the login's batch lists the databases it may enter, as the tree's database listings do.
                problems.AddRange(CatalogSql.Lint(batch.Text, render, list: false, mayCheckAccess: spec.Kind == "login").Select(problem => name + ": " + problem));
                var facts = spec.FactsFor(band);
                List<string> expected = [.. facts.Where(fact => !fact.Optional).Select(fact => fact.Id), .. PeekSql.Extras(spec)];
                List<string> optional = [.. facts.Where(fact => fact.Optional).Select(fact => fact.Id)];
                List<string> aliases = [.. Alias().Matches(batch.Text).Select(match => match.Groups[1].Value)];
                List<string> all = [.. expected, .. batch.Lists.SelectMany(list => list.DetailColumns is { } detail ? list.Columns.Concat(detail) : list.Columns), .. optional, .. optional.Count > 0 ? new[] { PeekSql.Refused } : []];
                if (!batch.Columns.SequenceEqual(expected) || !batch.Optional.SequenceEqual(optional) || !aliases.SequenceEqual(all)) problems.Add(name + ": its columns are " + string.Join(",", aliases));
                if (!batch.Text.StartsWith(PeekSql.Lookup(spec.Kind, parent, render.Band), StringComparison.Ordinal)) problems.Add(name + ": it does not find the object first");
                if (spec.Module != batch.Text.Contains("LEFT(m.definition COLLATE Latin1_General_100_BIN2, 1000000) AS [definition], CONVERT(bigint, DATALENGTH(m.definition)) / 2 AS [definitionLength], o.modify_date AS [definitionStamp]", StringComparison.Ordinal))
                    problems.Add(name + ": its module text");
                if (spec.Module)
                {
                    // A later page finds the object as the peek does, then reads from the kind's own FROM by code units.
                    var page = PeekSql.DefinitionPage(spec, parent);
                    problems.AddRange(CatalogSql.Lint(page, render, list: false, mayCheckAccess: false).Select(problem => name + " (page): " + problem));
                    if (!page.StartsWith(PeekSql.Lookup(spec.Kind, parent), StringComparison.Ordinal)
                        || !page.Contains("SELECT SUBSTRING(m.definition COLLATE Latin1_General_100_BIN2, @offset + 1, @take) AS [text], CONVERT(bigint, DATALENGTH(m.definition)) / 2 AS [length], o.modify_date AS [stamp] FROM ", StringComparison.Ordinal)
                        || !page.EndsWith("WHERE o.object_id = @object_id;\n", StringComparison.Ordinal))
                        problems.Add(name + ": its page");
                }
                // Each list reads the catalogue's columns first, in order, then its helpers, except those ListRow composes (their rows are checked
                // in ColumnAndParameterRows); User mapping reads databases instead.
                var lists = spec.ListSpecs.Where(list => list.Id != "userMapping").ToList();
                if (!batch.Lists.Select(list => list.Id).SequenceEqual(lists.Select(list => list.Id)) || batch.Mapping != spec.ListSpecs.Any(list => list.Id == "userMapping")
                    || batch.Lists.Zip(lists).Any(pair => !PeekSql.Composed.Contains(pair.First.Id) && !pair.First.Columns.Take(pair.Second.Columns.Count).SequenceEqual(pair.Second.Columns.Select(column => column.Id))))
                    problems.Add(name + ": its lists are not the catalogue's");
                // A column's collation and the database's are in different collations (the database's and the server's): compared
                // as they are, a database collated apart from its server fails the batch with Msg 468.
                if (batch.Lists.Any(list => list.Id == "columns") && !batch.Text.Contains("c.collation_name COLLATE Latin1_General_100_BIN2 <> d.collation_name COLLATE Latin1_General_100_BIN2", StringComparison.Ordinal))
                    problems.Add(name + ": it compares collation names across collations");
                if (batch.Mapping != batch.Text.Contains(PeekSql.MappingDatabases, StringComparison.Ordinal)) problems.Add(name + ": User mapping's databases");
                if (batch.Lists.Count + (batch.Mapping ? 1 : 0) > 0 && System.Text.RegularExpressions.Regex.Matches(batch.Text, @"SELECT TOP \(@take\) ").Count != batch.Lists.Count + (batch.Mapping ? 1 : 0) - noFiles)
                    problems.Add(name + ": a list without TOP (@take)");
            }
        check(renders == 252 && problems.Count == 0, "every peek kind (an index, key, constraint and trigger below each parent kind) renders for bands 12-17, on a box and a cloud server, passes the lint, and reads the catalogue's facts in order "
            + "as their ids, then its helpers, its lists and its optional group (" + renders + " renders" + (problems.Count > 0 ? "; first problem: " + problems[0] : ")"));
        var mappingProblems = CatalogSql.Lint(PeekSql.MappingUsers, new SqlRender(ExplorerCatalog.MinBand), list: false, mayCheckAccess: false);
        check(mappingProblems.Count == 0 && PeekSql.MappingUsers.Contains("sp.name = @object_name", StringComparison.Ordinal) && !PeekSql.MappingUsers.Contains("sql_logins", StringComparison.Ordinal),
            "User mapping's statement in each database passes the lint and finds the login's user by its SID, through the login's name: " + string.Join(", ", mappingProblems));
        var index = PeekSql.Render(peek.Kinds["index"], new SqlRender(17), peek.DefinitionPageChars, "table");
        var usage = index.Text[index.Text.IndexOf("BEGIN TRY", StringComparison.Ordinal)..];
        check(usage.Contains("sys.dm_db_index_usage_stats", StringComparison.Ordinal) && usage.Contains("IF ERROR_NUMBER() NOT IN (229, 262, 297, 300) THROW;", StringComparison.Ordinal)
            && index.Text.IndexOf("sys.dm_db_index_usage_stats", StringComparison.Ordinal) > index.Text.IndexOf("FROM sys.index_columns", StringComparison.Ordinal)
            && !PeekSql.Render(peek.Kinds["index"], new SqlRender(14), peek.DefinitionPageChars, "view").Text.Contains("optimize_for_sequential_key", StringComparison.Ordinal),
            "an index's usage is read last, inside TRY…CATCH that answers a refusal and raises any other error, and its band 15 option is left out below it");
        // A selective XML index also has no using index; only xml_index_type says which is primary. User mapping counts every
        // database the login may enter, past the batch's TOP, and a table type that uses a type is listed by its own names.
        var type = PeekSql.Dependencies("type", new SqlRender(17));
        check(index.Text.Contains("xi.xml_index_type = 0", StringComparison.Ordinal) && !index.Text.Contains("using_xml_index_id", StringComparison.Ordinal)
            && PeekSql.MappingDatabases.Contains("COUNT(*) OVER () AS total", StringComparison.Ordinal)
            && type.Contains("tt.name, tt.type_table_object_id", StringComparison.Ordinal) && PeekSql.KindOf("TT") == "tableType",
            "a primary XML index is told by its type, User mapping counts every database, and a table type is a type's user by its own names");
        var refusedLookup = false;
        try { PeekSql.Render(peek.Kinds["trigger"], new SqlRender(17), peek.DefinitionPageChars, "tableType"); } catch (InvalidOperationException) { refusedLookup = true; }
        var refusedKeyView = false;
        try { PeekSql.Render(peek.Kinds["key"], new SqlRender(17), peek.DefinitionPageChars, "view"); } catch (InvalidOperationException) { refusedKeyView = true; }
        var refusedConstraintView = false;
        try { PeekSql.Render(peek.Kinds["constraint"], new SqlRender(17), peek.DefinitionPageChars, "view"); } catch (InvalidOperationException) { refusedConstraintView = true; }
        check(refusedLookup && refusedKeyView && refusedConstraintView, "Peek finds no trigger below a table type and no key or constraint below a view");
        var constraint14 = PeekSql.Render(peek.Kinds["constraint"], new SqlRender(14), peek.DefinitionPageChars, "table");
        var constraint15 = PeekSql.Render(peek.Kinds["constraint"], new SqlRender(15), peek.DefinitionPageChars, "table");
        var table14 = PeekSql.Render(peek.Kinds["table"], new SqlRender(14), peek.DefinitionPageChars);
        var table15 = PeekSql.Render(peek.Kinds["table"], new SqlRender(15), peek.DefinitionPageChars);
        var key17 = PeekSql.Render(peek.Kinds["key"], new SqlRender(17), peek.DefinitionPageChars, "table");
        check(!constraint14.Text.Contains("sys.edge_constraints", StringComparison.Ordinal) && constraint15.Text.Contains("sys.edge_constraints", StringComparison.Ordinal)
            && !table14.Text.Contains("sys.edge_constraints", StringComparison.Ordinal) && table15.Text.Contains("sys.edge_constraints", StringComparison.Ordinal)
            && !table15.Text.Contains("dm_db_index_usage_stats", StringComparison.Ordinal) && !table15.Text.Contains("FOR XML", StringComparison.OrdinalIgnoreCase)
            && !table15.Text.Contains("STRING_AGG", StringComparison.OrdinalIgnoreCase) && key17.Text.Contains("sys.foreign_key_columns", StringComparison.Ordinal)
            && key17.Text.Contains("LEFT JOIN sys.all_columns AS rc", StringComparison.Ordinal)
            && table15.Text.Contains("te.type_desc COLLATE DATABASE_DEFAULT", StringComparison.Ordinal)
            && table15.Text.Contains("kc.type COLLATE DATABASE_DEFAULT", StringComparison.Ordinal)
            && table15.Text.Contains("ec.delete_referential_action_desc COLLATE DATABASE_DEFAULT", StringComparison.Ordinal)
            && key17.Text.Contains("fk.delete_referential_action_desc COLLATE DATABASE_DEFAULT", StringComparison.Ordinal)
            && key17.Text.Contains("fk.update_referential_action_desc COLLATE DATABASE_DEFAULT", StringComparison.Ordinal)
            && constraint15.Text.Contains("cc.type_desc COLLATE DATABASE_DEFAULT", StringComparison.Ordinal)
            && table15.Text.Contains("SELECT TOP (" + (PeekSql.TableObjectDetailCap + 1) + ") ", StringComparison.Ordinal)
            && table15.Text.Contains("SELECT 1 AS grp, 0 AS prio, 'FK'", StringComparison.Ordinal)
            && table15.Text.Contains("SELECT 2, 0, 'TE'", StringComparison.Ordinal)
            && table15.Text.Contains("SELECT 3, CASE WHEN i.is_primary_key = 1 THEN 0 WHEN i.is_unique_constraint = 1 THEN 1 ELSE 2 END, 'IC'", StringComparison.Ordinal),
            "edge constraints are gated to band 15+ in constraint and tableObjects, syspalnames columns coerce to DATABASE_DEFAULT across UNION ALL, "
            + "tableObjects prioritizes FK/trigger/PK/UQ details with overflow detection and uses no DMV, FOR XML or STRING_AGG");
        // Dependencies are their own request: sys.sql_expression_dependencies needs more than VIEW DEFINITION, and a login refused
        // it must still get the facts.
        var dependencyProblems = new List<string>();
        foreach (var (spec, parent) in Variants(peek))
        {
            if (spec.Dependencies)
                for (var band = ExplorerCatalog.MinBand; band <= ExplorerCatalog.MaxBand; band++)
                {
                    var render = new SqlRender(band);
                    var text = PeekSql.Dependencies(spec.Kind, render, parent);
                    dependencyProblems.AddRange(CatalogSql.Lint(text, render, list: false, mayCheckAccess: false).Select(problem => spec.Kind + " " + band + ": " + problem));
                    if (!text.StartsWith(PeekSql.Lookup(spec.Kind, parent), StringComparison.Ordinal) || System.Text.RegularExpressions.Regex.Matches(text, @"SELECT TOP \(@take\) x\.server_name").Count != 2)
                        dependencyProblems.Add(spec.Kind + ": it does not find the object first, then list both ways");
                    if (spec.Kind is not ("synonym" or "type" or "tableType") && text != PeekSql.Lookup(spec.Kind, parent) + PeekSql.Uses(render) + PeekSql.UsedBy(render))
                        dependencyProblems.Add(spec.Kind + ": it does not read the code's dependencies");
                }
            for (var band = ExplorerCatalog.MinBand; band <= ExplorerCatalog.MaxBand; band++)
                if (PeekSql.Render(spec, new SqlRender(band), peek.DefinitionPageChars, parent).Text.Contains("sql_expression_dependencies", StringComparison.OrdinalIgnoreCase)) dependencyProblems.Add(spec.Kind + " " + band + ": the facts read dependencies");
        }
        // View Dependencies reads one of the tab's two listings per level: the same text, after the same lookup.
        var levelProblems = new List<string>();
        var levels = 0;
        foreach (var (spec, parent) in Variants(peek))
        {
            if (!spec.Dependencies) continue;
            for (var band = ExplorerCatalog.MinBand; band <= ExplorerCatalog.MaxBand; band++)
            {
                var render = new SqlRender(band);
                var both = PeekSql.Dependencies(spec.Kind, render, parent);
                var lookup = PeekSql.Lookup(spec.Kind, parent);
                foreach (var usedBy in new[] { false, true })
                {
                    levels++;
                    var text = PeekSql.Level(spec.Kind, render, parent, usedBy);
                    levelProblems.AddRange(CatalogSql.Lint(text, render, list: true, mayCheckAccess: false).Select(problem => spec.Kind + " " + band + ": " + problem));
                    var listing = text[lookup.Length..];
                    if (!text.StartsWith(lookup, StringComparison.Ordinal) || System.Text.RegularExpressions.Regex.Matches(text, @"SELECT TOP \(@take\) x\.server_name").Count != 1
                        || (usedBy ? !both.EndsWith(listing, StringComparison.Ordinal) : !both.StartsWith(lookup + listing, StringComparison.Ordinal)))
                        levelProblems.Add(spec.Kind + " " + band + (usedBy ? " used by" : " uses") + ": it is not the lookup and one of the tab's listings");
                }
            }
        }
        var uses17 = PeekSql.Uses(new SqlRender(17));
        check(levels == 10 * 6 * 2 && levelProblems.Count == 0 && uses17.Contains("d.is_schema_bound_reference AS bound", StringComparison.Ordinal)
            && uses17.Contains("GROUP BY r.server_name", StringComparison.Ordinal) && uses17.Contains("o.type IN ('TR', 'TA')", StringComparison.Ordinal)
            && PeekSql.ParentKindOf("U ") == "table" && PeekSql.ParentKindOf("V") == "view" && PeekSql.ParentKindOf("TT") is null,
            "explorer.dependencies' batch is, for each kind with the tab (a trigger below a table and a view) and bands 12-17, the peek's lookup and one of the tab's two listings, "
            + "a TOP (@take) listing that passes the lint, grouped so schema-bound and not stays one row, naming a trigger's table or view (" + levels + " renders"
            + (levelProblems.Count > 0 ? "; first problem: " + levelProblems[0] : ")"));
        var synonymUses = PeekSql.Dependencies("synonym", new SqlRender(17));
        var typeUses = PeekSql.Dependencies("type", new SqlRender(17));
        check(dependencyProblems.Count == 0 && synonymUses.Contains("PARSENAME(sy.base_object_name, 1)", StringComparison.Ordinal) && typeUses.Contains("d.referenced_class = 6", StringComparison.Ordinal)
            && typeUses.Contains("sys.all_parameters", StringComparison.Ordinal),
            "each kind with a Dependencies tab has a batch, for bands 12-17, that finds the object, then lists both ways (a synonym's base object, what uses a type), passes the lint, and the facts batch reads no dependencies"
            + (dependencyProblems.Count > 0 ? ": " + dependencyProblems[0] : ""));
        var table = peek.Kinds["table"];
        var old = PeekSql.Render(table, new SqlRender(12), peek.DefinitionPageChars);
        var newest = PeekSql.Render(table, new SqlRender(17), peek.DefinitionPageChars);
        check(!old.Text.Contains("temporal_type") && !old.Text.Contains("ledger_type") && !old.Columns.Contains("temporal") && newest.Text.Contains("t.temporal_type_desc AS [temporal]")
            && newest.Text.Contains("t.ledger_type_desc AS [ledger]") && newest.Text.Contains("ep.name = N'microsoft_database_tools_support'"),
            "a table's temporal and ledger facts appear only from their bands, and System object counts tools-support objects as the tree does");
        // The lint still refuses what the batches avoid.
        check(CatalogSql.Lint(newest.Text, new SqlRender(13), false, false).Any(problem => problem.Contains("ledger_type")), "a table's band 17 batch fails the lint on a band 13 server");
    }

    /// <summary>A table's tableObjects rows across every object kind: PK, UQ, FK, Index (with key, descending, included, filter
    /// and Primary XML), Check, Default, Edge and Trigger (AFTER and INSTEAD OF), plus disabled/untrusted/clipped states.</summary>
    private static void TableObjectRows(Action<bool, string> check)
    {
        var details = new PeekSql.TableObjectDetails();
        details.IndexColumns[1] = [("Id", false, false)];
        details.IndexColumns[2] = [("Email", false, true)];
        details.IndexColumns[3] = [("Name", false, true), ("Id", false, false), ("Amount", true, false)];
        details.IndexColumns[5] = [("Id", true, false), ("Name", true, false)];
        details.IndexColumns[6] = [("OrderDate", true, false), ("Amount", true, false)];
        details.ForeignKeyColumns[10] = [("CustomerId", "Id")];
        details.ForeignKeyColumns[11] = [("TenantId", null), ("OrderId", null)];
        details.TriggerEvents[20] = ["INSERT", "UPDATE"];
        details.TriggerEvents[21] = ["DELETE"];
        string Show(object?[] row) => JsonSerializer.Serialize(row);
        var pk = PeekSql.TableObjectRow(new() { ["kindCode"] = "PK", ["name"] = "PK_Orders", ["indexId"] = 1, ["indexType"] = (byte)1, ["disabled"] = false }, details);
        var uq = PeekSql.TableObjectRow(new() { ["kindCode"] = "UQ", ["name"] = "UQ_Email", ["indexId"] = 2, ["indexType"] = (byte)2, ["disabled"] = true }, details);
        var fk = PeekSql.TableObjectRow(new() { ["kindCode"] = "F ", ["name"] = "FK_Cust", ["objectId"] = 10, ["refSchema"] = "Sales", ["refTable"] = "Customers", ["disabled"] = false, ["notTrusted"] = false }, details);
        var fkHidden = PeekSql.TableObjectRow(new() { ["kindCode"] = "F ", ["name"] = "FK_Hidden", ["objectId"] = 11, ["refSchema"] = null, ["refTable"] = null, ["disabled"] = false, ["notTrusted"] = true }, details);
        var ix = PeekSql.TableObjectRow(new() { ["kindCode"] = "IX", ["name"] = "IX_Name", ["indexId"] = 3, ["indexType"] = (byte)2, ["isUnique"] = true, ["disabled"] = false, ["filter"] = "([Name] IS NOT NULL)" }, details);
        var xmlIx = PeekSql.TableObjectRow(new() { ["kindCode"] = "IX", ["name"] = "PXML_Doc", ["indexId"] = 4, ["indexType"] = (byte)3, ["primaryXml"] = true, ["isUnique"] = false, ["disabled"] = false }, details);
        var cci = PeekSql.TableObjectRow(new() { ["kindCode"] = "IX", ["name"] = "CCI_Orders", ["indexId"] = 5, ["indexType"] = (byte)5, ["isUnique"] = false, ["disabled"] = false }, details);
        var ncci = PeekSql.TableObjectRow(new() { ["kindCode"] = "IX", ["name"] = "NCCI_Orders", ["indexId"] = 6, ["indexType"] = (byte)6, ["isUnique"] = false, ["disabled"] = false, ["filter"] = "([Amount]>(0))" }, details);
        var ck = PeekSql.TableObjectRow(new() { ["kindCode"] = "C ", ["name"] = "CK_Amt", ["expr"] = "([Amount]>=(0))", ["disabled"] = true, ["notTrusted"] = true }, details);
        var df = PeekSql.TableObjectRow(new() { ["kindCode"] = "D ", ["name"] = "DF_Date", ["colName"] = "OrderDate", ["expr"] = "(sysutcdatetime())" }, details);
        var ec = PeekSql.TableObjectRow(new() { ["kindCode"] = "EC", ["name"] = "EC_Link", ["deleteAction"] = "CASCADE", ["disabled"] = false, ["notTrusted"] = false }, details);
        var trAfter = PeekSql.TableObjectRow(new() { ["kindCode"] = "TR", ["name"] = "TR_Audit", ["objectId"] = 20, ["insteadOf"] = false, ["disabled"] = false }, details);
        var trInstead = PeekSql.TableObjectRow(new() { ["kindCode"] = "TR", ["name"] = "TR_Del", ["objectId"] = 21, ["insteadOf"] = true, ["disabled"] = true }, details);
        check(pk is ["Primary key", "PK_Orders", "Clustered ([Id])", "Active"]
            && uq is ["Unique constraint", "UQ_Email", "Nonclustered ([Email] DESC)", "Disabled"]
            && fk is ["Foreign key", "FK_Cust", "([CustomerId]) \u2192 [Sales].[Customers] ([Id])", "Trusted"]
            && fkHidden is ["Foreign key", "FK_Hidden", "([TenantId], [OrderId])", "Not trusted"]
            && ix is ["Index", "IX_Name", "Unique nonclustered ([Name] DESC, [Id]) INCLUDE ([Amount]) WHERE ([Name] IS NOT NULL)", "Active"]
            && xmlIx is ["Index", "PXML_Doc", "Primary XML", "Active"]
            && cci is ["Index", "CCI_Orders", "Clustered columnstore", "Active"]
            && ncci is ["Index", "NCCI_Orders", "Nonclustered columnstore ([OrderDate], [Amount]) WHERE ([Amount]>(0))", "Active"]
            && ck is ["Check constraint", "CK_Amt", "([Amount]>=(0))", "Disabled"]
            && df is ["Default constraint", "DF_Date", "[OrderDate] = (sysutcdatetime())", "Active"]
            && ec is ["Edge constraint", "EC_Link", "ON DELETE CASCADE", "Trusted"]
            && trAfter is ["Trigger", "TR_Audit", "AFTER INSERT, UPDATE", "Active"]
            && trInstead is ["Trigger", "TR_Del", "INSTEAD OF DELETE", "Disabled"],
            "tableObjects composes Kind, Name, Summary and Status for every table child kind: " + Show(pk) + " " + Show(cci) + " " + Show(ncci) + " " + Show(trAfter));

        // Names with commas, parentheses and brackets stay unambiguous: bracketed as scripts write them, ] doubled.
        var hostile = new PeekSql.TableObjectDetails();
        hostile.IndexColumns[7] = [("A, B", false, false), ("C)", false, true), ("x]y", true, false)];
        hostile.ForeignKeyColumns[30] = [("Cust (Id)", "Id]")];
        var hostileIx = PeekSql.TableObjectRow(new() { ["kindCode"] = "IX", ["name"] = "IX_H", ["indexId"] = 7, ["indexType"] = (byte)2, ["isUnique"] = false, ["disabled"] = false }, hostile);
        var hostileFk = PeekSql.TableObjectRow(new() { ["kindCode"] = "F ", ["name"] = "FK_H", ["objectId"] = 30, ["refSchema"] = "S.x", ["refTable"] = "T]", ["disabled"] = false, ["notTrusted"] = false }, hostile);
        var hostileDf = PeekSql.TableObjectRow(new() { ["kindCode"] = "D ", ["name"] = "DF_H", ["colName"] = "a = b", ["expr"] = "((1))" }, hostile);
        check(hostileIx is [_, _, "Nonclustered ([A, B], [C)] DESC) INCLUDE ([x]]y])", _]
            && hostileFk is [_, _, "([Cust (Id)]) \u2192 [S.x].[T]]] ([Id]]])", _]
            && hostileDf is [_, _, "[a = b] = ((1))", _],
            "tableObjects summaries bracket column and table names so commas, parentheses and brackets in them read unambiguously: "
            + Show(hostileIx) + " " + Show(hostileFk) + " " + Show(hostileDf));

        // The detail cap cut index 3 after its second key column (the row past the cap was index 3's): index 3 says its keys
        // are cut and its INCLUDE list unknown, index 8 (never reached) says its columns are unknown, and earlier owners
        // (FK 10, trigger 20, PK index 1) stay complete. Only objects left out truncate the list.
        var cut = new PeekSql.TableObjectDetails { Cut = ("IC", 3, false) };
        cut.ForeignKeyColumns[10] = [("CustomerId", "Id")];
        cut.TriggerEvents[20] = ["INSERT"];
        cut.IndexColumns[1] = [("Id", false, false)];
        cut.IndexColumns[3] = [("Name", false, true), ("Id", false, false)];
        Dictionary<string, object?> Ix(string name, int id) => new() { ["kindCode"] = "IX", ["name"] = name, ["indexId"] = id, ["indexType"] = (byte)2, ["isUnique"] = false, ["disabled"] = false };
        var cutRaw = new List<Dictionary<string, object?>>
        {
            new() { ["kindCode"] = "PK", ["name"] = "PK_Orders", ["indexId"] = 1, ["indexType"] = (byte)1, ["disabled"] = false },
            new() { ["kindCode"] = "F ", ["name"] = "FK_Cust", ["objectId"] = 10, ["refSchema"] = "Sales", ["refTable"] = "Customers", ["disabled"] = false, ["notTrusted"] = false },
            Ix("IX_Cut", 3), Ix("IX_Unread", 8),
            new() { ["kindCode"] = "IX", ["name"] = "CCI_Unread", ["indexId"] = 9, ["indexType"] = (byte)5, ["isUnique"] = false, ["disabled"] = false },
            new() { ["kindCode"] = "TR", ["name"] = "TR_Audit", ["objectId"] = 20, ["insteadOf"] = false, ["disabled"] = false }
        };
        var cutList = PeekSql.TableObjectList(cutRaw, false, cut);
        var moreList = PeekSql.TableObjectList(cutRaw, true, cut);
        check(cutList.Truncated is null && moreList.Truncated is true
            && cutList.Rows is [["Primary key", "PK_Orders", "Clustered ([Id])", _], ["Foreign key", "FK_Cust", "([CustomerId]) \u2192 [Sales].[Customers] ([Id])", _],
                ["Index", "IX_Cut", "Nonclustered ([Name] DESC, [Id], \u2026)", _], ["Index", "IX_Unread", "Nonclustered (\u2026)", _],
                ["Index", "CCI_Unread", "Clustered columnstore", _], ["Trigger", "TR_Audit", "AFTER INSERT", _]],
            "a detail cut marks the owner it landed in and owners after it as incomplete, leaves earlier owners whole, and does not truncate the list: "
            + JsonSerializer.Serialize(cutList));
        // A cut after an included column was read lands in INCLUDE; cut FK and trigger owners end their lists in the marker too.
        var cutInclude = new PeekSql.TableObjectDetails { Cut = ("IC", 3, true) };
        cutInclude.IndexColumns[3] = [("Name", false, false), ("Amount", true, false)];
        cutInclude.ForeignKeyColumns[10] = [("A", "X")];
        var cutFk = new PeekSql.TableObjectDetails { Cut = ("FK", 10, false) };
        cutFk.ForeignKeyColumns[10] = [("A", "X")];
        var cutTr = new PeekSql.TableObjectDetails { Cut = ("TE", 20, false) };
        cutTr.TriggerEvents[20] = ["INSERT"];
        var fkRaw = new Dictionary<string, object?> { ["kindCode"] = "F ", ["name"] = "FK", ["objectId"] = 10, ["refSchema"] = "dbo", ["refTable"] = "P", ["disabled"] = false, ["notTrusted"] = false };
        var trRaw = new Dictionary<string, object?> { ["kindCode"] = "TR", ["name"] = "TR", ["objectId"] = 20, ["insteadOf"] = false, ["disabled"] = false };
        check(PeekSql.TableObjectRow(Ix("IX", 3), cutInclude) is [_, _, "Nonclustered ([Name]) INCLUDE ([Amount], \u2026)", _]
            && PeekSql.TableObjectRow(fkRaw, cutInclude) is [_, _, "([A]) \u2192 [dbo].[P] ([X])", _]
            && PeekSql.TableObjectRow(fkRaw, cutFk) is [_, _, "([A], \u2026) \u2192 [dbo].[P] ([X], \u2026)", _]
            && PeekSql.TableObjectRow(trRaw, cutTr) is [_, _, "AFTER INSERT, \u2026", _]
            && PeekSql.TableObjectRow(trRaw, cutFk) is [_, _, "AFTER \u2026", _]
            && PeekSql.TableObjectRow(Ix("IX", 3), new PeekSql.TableObjectDetails()) is [_, _, "Nonclustered", _],
            "a cut in INCLUDE, a foreign key's or a trigger's details ends that list in the marker, an owner never reached says so, and without a cut nothing is marked");

        // A cut exactly at an index's first included column leaves its keys whole and its INCLUDE list unread.
        var cutAtInclude = new PeekSql.TableObjectDetails { Cut = ("IC", 3, true) };
        cutAtInclude.IndexColumns[3] = [("Name", false, false), ("Id", false, true)];
        check(PeekSql.TableObjectRow(Ix("IX", 3), cutAtInclude) is [_, _, "Nonclustered ([Name], [Id] DESC) INCLUDE (…)", _],
            "a cut at an index's first included column marks INCLUDE, not the complete key list: " + Show(PeekSql.TableObjectRow(Ix("IX", 3), cutAtInclude)));

        // Reading: rows below the cap are added; the row past it is not, and names the owner the cut landed in and whether
        // that row was an included column.
        Dictionary<string, object?> Detail(string kind, int owner, string col, bool included) =>
            new() { ["detailKind"] = kind, ["ownerId"] = owner, ["included"] = included, ["descending"] = false, ["colName"] = col, ["refColName"] = null };
        var read = new PeekSql.TableObjectDetails();
        var kept = PeekSql.AddTableObjectDetail(read, Detail("IC", 3, "Name", false), 0);
        var keptLast = PeekSql.AddTableObjectDetail(read, Detail("IC ", 3, "Id", false), PeekSql.TableObjectDetailCap - 1);
        var stopped = PeekSql.AddTableObjectDetail(read, Detail("IC", 3, "Amount", true), PeekSql.TableObjectDetailCap);
        check(kept && keptLast && !stopped && read.Cut == ("IC", 3, true)
            && read.IndexColumns[3] is [("Name", false, false), ("Id", false, false)],
            "reading detail rows keeps every row below the cap and records the row past it as the cut, at its owner and included flag, without adding it");

        check(PeekSql.ConstraintType("PRIMARY_KEY_CONSTRAINT") == "Primary key" && PeekSql.ConstraintType("UNIQUE_CONSTRAINT") == "Unique constraint"
            && PeekSql.ConstraintType("FOREIGN_KEY_CONSTRAINT") == "Foreign key" && PeekSql.ConstraintType("CHECK_CONSTRAINT") == "Check constraint"
            && PeekSql.ConstraintType("DEFAULT_CONSTRAINT") == "Default constraint" && PeekSql.ConstraintType("EDGE_CONSTRAINT") == "Edge constraint"
            && PeekSql.ConstraintType("SOMETHING_NEW") == "SOMETHING_NEW",
            "key and constraint type codes read as the Indexes & keys list's kinds, and an unknown code passes through");
        var exact = new string('x', PeekSql.MaxExpressionChars);
        var over = new string('x', PeekSql.MaxExpressionChars + 1);
        var surrogate = new string('x', PeekSql.MaxExpressionChars - 1) + "\U0001F600";
        check(PeekSql.ClipExpression(exact) == exact && PeekSql.ClipExpression(over) == exact + "\u2026"
            && PeekSql.ClipExpression(surrogate) == new string('x', PeekSql.MaxExpressionChars - 1) + "\u2026" && PeekSql.ClipExpression(null) is null,
            "expression clipping leaves strings up to MaxExpressionChars intact and clips longer ones without splitting a UTF-16 surrogate pair");
    }

    /// <summary>A Columns or Parameters row from the parts its statement reads: every shown field, and the declaration as T-SQL.</summary>
    private static void ColumnAndParameterRows(Action<bool, string> check)
    {
        static Dictionary<string, object?> Column(string name, string type, Action<Dictionary<string, object?>>? more = null)
        {
            var raw = new Dictionary<string, object?>
            {
                ["name"] = name, ["quotedName"] = "[" + name.Replace("]", "]]") + "]", ["type"] = type, ["quotedType"] = "[" + type + "]", ["quotedTypeSchema"] = "[sys]", ["userDefined"] = false,
                ["assemblyType"] = false, ["baseType"] = null, ["maxLength"] = (short)4, ["precision"] = (byte)10, ["scale"] = (byte)0, ["nullable"] = true, ["identity"] = false, ["seed"] = null,
                ["increment"] = null, ["computed"] = false, ["computedText"] = null, ["persisted"] = null, ["defaultText"] = null, ["collation"] = null, ["sparse"] = false, ["columnSet"] = false,
                ["rowGuid"] = false, ["generated"] = (byte)0, ["hidden"] = false, ["mask"] = null, ["xmlDocument"] = false, ["quotedXmlSchema"] = null, ["quotedXmlCollection"] = null, ["xmlSchema"] = null,
                ["xmlCollection"] = null, ["vectorDimensions"] = null, ["primaryKey"] = false, ["foreignKey"] = false
            };
            more?.Invoke(raw);
            return raw;
        }
        string Show(object?[] row) => JsonSerializer.Serialize(row);
        var id = PeekSql.ListRow("columns", Column("Id", "int", raw => { raw["nullable"] = false; raw["identity"] = true; raw["seed"] = 1; raw["increment"] = 1; raw["primaryKey"] = true; raw["foreignKey"] = true; }));
        check(id is ["Id", "int", false, "PK, FK", "1, 1", null, null, "[Id] int IDENTITY(1,1) NOT NULL"], "an identity key column reads its key, seed and increment, and its declaration: " + Show(id));
        var dated = PeekSql.ListRow("columns", Column("Order]Date", "datetime2", raw => { raw["scale"] = (byte)3; raw["nullable"] = false; raw["defaultText"] = "(sysutcdatetime())"; }));
        check(dated is ["Order]Date", "datetime2(3)", false, null, null, null, "(sysutcdatetime())", "[Order]]Date] datetime2(3) NOT NULL DEFAULT (sysutcdatetime())"],
            "a column's default is its expression without the constraint's name, and its name is quoted as QUOTENAME writes it: " + Show(dated));
        var text = PeekSql.ListRow("columns", Column("Name", "nvarchar", raw => { raw["maxLength"] = (short)-1; raw["collation"] = "Latin1_General_BIN2"; raw["sparse"] = true; }));
        check(text is [_, "nvarchar(max)", true, null, null, null, null, "[Name] nvarchar(max) COLLATE Latin1_General_BIN2 SPARSE NULL"], "a collation other than the database's and SPARSE are declared: " + Show(text));
        var total = PeekSql.ListRow("columns", Column("Total", "decimal", raw => { raw["precision"] = (byte)19; raw["scale"] = (byte)4; raw["computed"] = true; raw["computedText"] = "([Qty]*[Price])"; raw["persisted"] = true; raw["nullable"] = false; }));
        var loose = PeekSql.ListRow("columns", Column("Half", "int", raw => { raw["computed"] = true; raw["computedText"] = "([Qty]/(2))"; raw["persisted"] = false; }));
        check(total is [_, "decimal(19,4)", false, null, null, "([Qty]*[Price])", null, "[Total] AS ([Qty]*[Price]) PERSISTED NOT NULL"] && loose is [.., "[Half] AS ([Qty]/(2))"],
            "a computed column is declared by its expression, with PERSISTED (and NOT NULL only then): " + Show(total) + " " + Show(loose));
        var phone = PeekSql.ListRow("columns", Column("Phone", "Phone]Number", raw => { raw["userDefined"] = true; raw["baseType"] = "nvarchar"; raw["maxLength"] = (short)40; raw["quotedType"] = "[Phone]]Number]"; raw["quotedTypeSchema"] = "[Sales]"; }));
        var doc = PeekSql.ListRow("columns", Column("Doc", "xml", raw => { raw["maxLength"] = (short)-1; raw["xmlDocument"] = true; raw["xmlSchema"] = "dbo"; raw["xmlCollection"] = "Orders"; raw["quotedXmlSchema"] = "[dbo]"; raw["quotedXmlCollection"] = "[Orders]"; }));
        check(phone is [_, "Phone]Number(nvarchar(20))", .., "[Phone] [Sales].[Phone]]Number] NULL"] && doc is [_, "XML(DOCUMENT dbo.Orders)", .., "[Doc] xml(DOCUMENT [dbo].[Orders]) NULL"],
            "a user type is declared schema-qualified as Script As writes it, and an XML column with its schema collection: " + Show(phone) + " " + Show(doc));
        var start = PeekSql.ListRow("columns", Column("ValidFrom", "datetime2", raw => { raw["scale"] = (byte)7; raw["nullable"] = false; raw["generated"] = (byte)1; raw["hidden"] = true; }));
        var guid = PeekSql.ListRow("columns", Column("Row", "uniqueidentifier", raw => { raw["nullable"] = false; raw["rowGuid"] = true; raw["defaultText"] = "(newsequentialid())"; }));
        var set = PeekSql.ListRow("columns", Column("Props", "xml", raw => { raw["maxLength"] = (short)-1; raw["columnSet"] = true; }));
        check(start is [.., "[ValidFrom] datetime2(7) GENERATED ALWAYS AS ROW START HIDDEN NOT NULL"] && guid is [.., "[Row] uniqueidentifier ROWGUIDCOL NOT NULL DEFAULT (newsequentialid())"]
            && set is [.., "[Props] xml COLUMN_SET FOR ALL_SPARSE_COLUMNS"], "a period column, a ROWGUIDCOL column and a column set are declared: " + Show(start) + " " + Show(guid) + " " + Show(set));
        var big = PeekSql.ListRow("columns", Column("N", "bigint", raw => { raw["identity"] = true; raw["seed"] = 1000000000000m; raw["increment"] = -5L; raw["nullable"] = false; }));
        check(big is [_, _, _, _, "1000000000000, -5", .., "[N] bigint IDENTITY(1000000000000,-5) NOT NULL"], "an identity's seed and increment are written as invariant numbers: " + Show(big));
        // The batch reads a seed and increment as text, so a numeric(38) one past System.Decimal's range still reads.
        var huge = PeekSql.ListRow("columns", Column("H", "numeric", raw => { raw["precision"] = (byte)38; raw["identity"] = true; raw["seed"] = "99999999999999999999999999999999999999"; raw["increment"] = "1"; raw["nullable"] = false; }));
        check(huge is [_, "numeric(38,0)", _, _, "99999999999999999999999999999999999999, 1", .., "[H] numeric(38,0) IDENTITY(99999999999999999999999999999999999999,1) NOT NULL"],
            "an identity's seed read as text is written as it is, past System.Decimal's range: " + Show(huge));
        var ledger = PeekSql.ListRow("columns", Column("ledger_start_transaction_id", "bigint", raw => { raw["nullable"] = false; raw["generated"] = (byte)5; raw["hidden"] = true; }));
        var sequence = PeekSql.ListRow("columns", Column("ledger_end_sequence_number", "bigint", raw => { raw["generated"] = (byte)8; raw["hidden"] = true; }));
        var masked = PeekSql.ListRow("columns", Column("Email", "varchar", raw => { raw["maxLength"] = (short)100; raw["mask"] = "partial(1, \"X''X\", 0)"; }));
        check(ledger is [.., "[ledger_start_transaction_id] bigint GENERATED ALWAYS AS TRANSACTION_ID START HIDDEN NOT NULL"]
            && sequence is [.., "[ledger_end_sequence_number] bigint GENERATED ALWAYS AS SEQUENCE_NUMBER END HIDDEN NULL"]
            && masked is [.., "[Email] varchar(100) MASKED WITH (FUNCTION = N'partial(1, \"X''X\", 0)') NULL"],
            "a ledger table's generated columns and a masked column are declared: " + Show(ledger) + " " + Show(sequence) + " " + Show(masked));
        var stream = PeekSql.ListRow("columns", Column("Doc", "varbinary", raw => { raw["maxLength"] = (short)-1; raw["filestream"] = true; }));
        var replicated = PeekSql.ListRow("columns", Column("R", "int", raw => { raw["identity"] = true; raw["seed"] = "1"; raw["increment"] = "1"; raw["notForReplication"] = true; raw["nullable"] = false; }));
        check(stream is [.., "[Doc] varbinary(max) FILESTREAM NULL"] && replicated is [.., "[R] int IDENTITY(1,1) NOT FOR REPLICATION NOT NULL"],
            "a FILESTREAM column and an identity NOT FOR REPLICATION are declared: " + Show(stream) + " " + Show(replicated));
        check(PeekSql.Literal(new TimeSpan(0, 1, 2, 3, 400)) == "'01:02:03.4000000'" && PeekSql.Literal(new DateTime(2024, 1, 2, 3, 4, 5)) == "'2024-01-02T03:04:05'",
            "a CLR default's time and date are written as quoted literals: " + PeekSql.Literal(new TimeSpan(0, 1, 2, 3, 400)));

        static Dictionary<string, object?> Parameter(string name, string type, string module, Action<Dictionary<string, object?>>? more = null)
        {
            var raw = new Dictionary<string, object?>
            {
                ["name"] = name, ["type"] = type, ["quotedType"] = "[" + type + "]", ["quotedTypeSchema"] = "[sys]", ["userDefined"] = false, ["assemblyType"] = false, ["tableType"] = false,
                ["typeSchema"] = "sys", ["baseType"] = null, ["maxLength"] = (short)4, ["precision"] = (byte)10, ["scale"] = (byte)0, ["output"] = false, ["readOnly"] = false, ["hasDefault"] = false,
                ["defaultValue"] = null, ["xmlDocument"] = false, ["quotedXmlSchema"] = null, ["quotedXmlCollection"] = null, ["xmlSchema"] = null, ["xmlCollection"] = null, ["cursor"] = false,
                ["moduleType"] = module, ["nullable"] = true
            };
            more?.Invoke(raw);
            return raw;
        }
        var defaults = ModuleHeader.ParameterDefaultTexts("CREATE PROCEDURE p @OrderId int = 0 OUTPUT, @Name nvarchar(20) = N'x', @Rows dbo.Rows READONLY, @c CURSOR VARYING OUTPUT AS SELECT 1");
        var order = PeekSql.ListRow("parameters", Parameter("@OrderId", "int", "P ", raw => raw["output"] = true), defaults);
        var name = PeekSql.ListRow("parameters", Parameter("@Name", "nvarchar", "P ", raw => raw["maxLength"] = (short)40), defaults);
        var rows = PeekSql.ListRow("parameters", Parameter("@Rows", "Rows", "P ", raw => { raw["userDefined"] = true; raw["tableType"] = true; raw["readOnly"] = true; raw["typeSchema"] = "dbo"; raw["quotedTypeSchema"] = "[dbo]"; }), defaults);
        var cursor = PeekSql.ListRow("parameters", Parameter("@c", "int", "P ", raw => { raw["cursor"] = true; raw["output"] = true; }), defaults);
        check(order is ["@OrderId", "int", "Input/Output", "0", "@OrderId int = 0 OUTPUT"] && name is [_, "nvarchar(20)", "Input", "N'x'", "@Name nvarchar(20) = N'x'"]
            && rows is [_, "dbo.Rows", "Input", null, "@Rows [dbo].[Rows] READONLY"] && cursor is [_, "cursor", "Input/Output", null, "@c CURSOR VARYING OUTPUT"],
            "a T-SQL module's parameters read their direction, their default from the header, and their declaration: " + Show(order) + " " + Show(name) + " " + Show(rows) + " " + Show(cursor));
        var clr = PeekSql.ListRow("parameters", Parameter("@s", "nvarchar", "PC", raw => { raw["maxLength"] = (short)-1; raw["hasDefault"] = true; raw["defaultValue"] = "it's"; }), null);
        var clrNull = PeekSql.ListRow("parameters", Parameter("@n", "int", "FS", raw => raw["hasDefault"] = true), null);
        var unread = PeekSql.ListRow("parameters", Parameter("@a", "int", "P "), null);
        check(clr is [.., "N'it''s'", "@s nvarchar(max) = N'it''s'"] && clrNull is [.., "NULL", "@n int = NULL"] && unread is [.., null, "@a int"],
            "a CLR module's default comes from sys.parameters as a literal, and an unread header gives none: " + Show(clr) + " " + Show(clrNull) + " " + Show(unread));
        // A natively compiled module's NOT NULL parameter; a table-valued or cursor one is never declared NOT NULL.
        var native = ModuleHeader.ParameterDefaultTexts("CREATE PROCEDURE p @p int NOT NULL = 1 WITH NATIVE_COMPILATION, SCHEMABINDING AS BEGIN ATOMIC WITH (TRANSACTION ISOLATION LEVEL = SNAPSHOT, LANGUAGE = N'us_english') END");
        var notNull = PeekSql.ListRow("parameters", Parameter("@p", "int", "P ", raw => raw["nullable"] = false), native);
        var table = PeekSql.ListRow("parameters", Parameter("@t", "Rows", "P ", raw => { raw["userDefined"] = true; raw["tableType"] = true; raw["readOnly"] = true; raw["nullable"] = false; raw["quotedTypeSchema"] = "[dbo]"; }), null);
        check(notNull is [.., "1", "@p int NOT NULL = 1"] && table is [.., "@t [dbo].[Rows] READONLY"], "a native module's NOT NULL parameter is declared so: " + Show(notNull) + " " + Show(table));
    }

    /// <summary>A text read as the renderer reads it: SUBSTRING's page of <paramref name="size"/> from each offset, trimmed as the backend trims it.</summary>
    private static List<string> Pages(string text, int size)
    {
        var pages = new List<string>();
        for (var offset = 0; offset < text.Length;)
        {
            var page = PeekSql.Trim(text.Substring(offset, Math.Min(size, text.Length - offset)), offset, text.Length);
            pages.Add(page);
            offset += page.Length;
        }
        return pages;
    }

    /// <summary>Each peek kind with the parent kinds it is found below (none for a kind that is not a child).</summary>
    private static IEnumerable<(PeekKindSpec Spec, string? Parent)> Variants(CatalogPeek peek) =>
        peek.Kinds.Values.SelectMany(spec => PeekSql.Parents.TryGetValue(spec.Kind, out var parents) ? parents.Select(parent => (spec, (string?)parent)) : [(spec, null)]);

    private static void Words(Action<bool, string> check)
    {
        check(PeekSql.KindOf("U ") == "table" && PeekSql.KindOf("ET") == "table" && PeekSql.KindOf("V ") == "view" && PeekSql.KindOf("PC") == "procedure" && PeekSql.KindOf("IF") == "function"
            && PeekSql.KindOf("SN") == "synonym" && PeekSql.KindOf("SO") == "sequence" && PeekSql.KindOf("TR") is null && PeekSql.KindOf(null) is null,
            "a dependency's type maps to the Object Explorer kind the tree lists it as, and triggers and unknown types to none");
        string? Sub(string kind, string type, int temporal = 0, int ledger = 0, bool node = false, bool system = false, int ledgerView = 0) =>
            PeekSql.SubtypeOf(kind, type, temporal, ledger, node, false, false, false, false, system, ledgerView, false);
        check(Sub("function", "AF") == "aggregate" && Sub("function", "IF") == "inline" && Sub("function", "FS") == "clrScalar" && Sub("procedure", "PC") == "clr"
            && Sub("procedure", "X ", system: true) == "extended" && Sub("procedure", "P ", system: true) == "system" && Sub("procedure", "P ") == "sql"
            && Sub("table", "U ", ledger: 1) == "ledgerHistory" && Sub("table", "U ", temporal: 2) == "systemVersioned" && Sub("table", "U ", node: true) == "graphNode" && Sub("table", "U ") is null
            && Sub("view", "V ", ledgerView: 1) == "ledger" && Sub("view", "V ", system: true) == "system" && Sub("view", "V ") is null && PeekSql.SubtypeOf("synonym", "SN", 0, 0, false, false, false, false, false, false, 0, false) is null,
            "a dependency's subtype is the one the tree lists it with: a function's and procedure's by type, a table's and view's by their flags");
        check(PeekSql.ExecuteAsWord(PeekSql.Caller, null) == "CALLER" && PeekSql.ExecuteAsWord(-2, "dbo") == "OWNER" && PeekSql.ExecuteAsWord(5, "app") == "app"
            && PeekSql.ExecuteAsWord(null, null) is null, "EXECUTE AS reads CALLER, OWNER or the user's name, and nothing for an object without a module");
        check(PeekSql.Growth(8192, false, -1) == "By 64 MB, unlimited" && PeekSql.Growth(10, true, 268435456) == "By 10 percent, limited to 2,097,152 MB"
            && PeekSql.Growth(0, false, -1) == "None" && PeekSql.Growth(64, false, 0) == "None" && PeekSql.Growth(100, false, 1000) == "By 0.78 MB, limited to 7.81 MB",
            "a file's autogrowth reads as SSMS's Files page words it: by size or percent, and its limit");
        check(PeekSql.IndexType(1, false) == "Clustered" && PeekSql.IndexType(2, false) == "Nonclustered" && PeekSql.IndexType(3, true) == "Primary XML" && PeekSql.IndexType(3, false) == "Secondary XML"
            && PeekSql.IndexType(6, false) == "Nonclustered columnstore" && PeekSql.IndexType(9, false) == "Other", "an index's type reads in Index Properties' words");
        check(PeekSql.LoginType("S ") == "SQL Server authentication" && PeekSql.LoginType("U") == "Windows user" && PeekSql.LoginType("E") == "Microsoft Entra user" && PeekSql.LoginType("Q") == "Q"
            && PeekSql.CacheWord(false, 50) == "No cache" && PeekSql.CacheWord(true, null) == "Default size" && PeekSql.CacheWord(true, 1000) == "1,000",
            "a login's type and a sequence's cache read in SSMS's words");
        var listRow = PeekSql.ListRow("indexColumns", new() { ["name"] = "Name", ["included"] = true, ["descending"] = false, ["type"] = "nvarchar", ["maxLength"] = (short)100, ["precision"] = (byte)0,
            ["scale"] = (byte)0, ["userDefined"] = false });
        var keyPkRow = PeekSql.ListRow("keyColumns", new() { ["name"] = "Id", ["referencedColumn"] = null, ["descending"] = true, ["type"] = "int", ["maxLength"] = (short)4, ["precision"] = (byte)10,
            ["scale"] = (byte)0, ["userDefined"] = false });
        var keyFkRow = PeekSql.ListRow("keyColumns", new() { ["name"] = "ParentId", ["referencedColumn"] = "Id", ["descending"] = null, ["type"] = "int", ["maxLength"] = (short)4, ["precision"] = (byte)10,
            ["scale"] = (byte)0, ["userDefined"] = false });
        var fileRow = PeekSql.ListRow("files", new() { ["name"] = "f", ["type"] = "ROWS", ["size"] = 8192L, ["growth"] = 8192, ["path"] = "C:\\x.mdf", ["percentGrowth"] = false, ["maxSize"] = -1 });
        check(listRow is ["Name", true, false, "nvarchar(50)"] && keyPkRow is ["Id", null, true, "int"] && keyFkRow is ["ParentId", "Id", null, "int"]
            && fileRow is ["f", "ROWS", 8192L, "By 64 MB, unlimited", "C:\\x.mdf"],
            "an index or key column's type and a file's growth read as the tree and SSMS's Files page write them: " + JsonSerializer.Serialize(listRow) + " " + JsonSerializer.Serialize(keyFkRow));
        TableObjectRows(check);
        ColumnAndParameterRows(check);
        check(PeekSql.FunctionType("SQL_SCALAR_FUNCTION") == "Scalar-valued" && PeekSql.FunctionType("SQL_INLINE_TABLE_VALUED_FUNCTION") == "Inline table-valued"
            && PeekSql.FunctionType("SQL_TABLE_VALUED_FUNCTION") == "Multi-statement table-valued" && PeekSql.FunctionType("AGGREGATE_FUNCTION") == "CLR aggregate"
            && PeekSql.FunctionType("SOMETHING_NEW") == "SOMETHING_NEW", "a function's type is in SSMS's words, and an unknown type as the server names it");
        // A page of 10 code units whose last is a pair's first half: kept at the text's end, otherwise the half moves to the next page.
        var pair = new string('x', 9) + "\U0001F600"[..1];
        check(PeekSql.Trim("abc", 0, 3) == "abc" && PeekSql.Trim("abc", 0, 9) == "abc" && PeekSql.Trim(pair, 0, 11) == new string('x', 9) && PeekSql.Trim(pair, 5, 15) == pair
            && PeekSql.Trim(pair, 5, 16) == new string('x', 9) && PeekSql.Trim("", 3, 9) == "",
            "a page never ends inside a surrogate pair before the text's end, so the pages put together are the text");
        var whole = new string('a', 999_999) + "\U0001F600" + new string('b', 999_999) + "\U0001F600";
        var pages = Pages(whole, 1_000_000);
        check(pages.Count == 3 && pages[0].Length == 999_999 && pages[1].Length == 1_000_000 && pages[2] == "b\U0001F600" && string.Concat(pages) == whole,
            "a long module's pages, each from the offset the last ended at, start with a whole pair and put together the text: " + string.Join(",", pages.Select(page => page.Length)));
        check(PeekSql.Stamp(new DateTime(2026, 11, 9, 12, 30, 15, 123)) == 1_794_227_415_123L
            && PeekSql.Stamp(new DateTime(2026, 11, 9, 12, 30, 15, 124)) - PeekSql.Stamp(new DateTime(2026, 11, 9, 12, 30, 15, 123)) == 1,
            "a module's stamp is its modify_date in milliseconds since 1970, which tells two edits a millisecond apart");
    }

    private static async Task RequestsAsync(Action<bool, string> check)
    {
        using (var sql = new SqlService())
        {
            async Task<string> Code(string body)
            {
                try { await sql.DispatchAsync("explorer.peek", JsonDocument.Parse(body).RootElement, Json); return "ok"; }
                catch (RequestException error) { return error.Code; }
                catch (JsonException) { return "JSON"; }
            }
            string Body(string target, string? connection = null, string? request = null) =>
                "{\"connectionId\":\"" + (connection ?? Guid.NewGuid().ToString()) + "\",\"requestId\":\"" + (request ?? Guid.NewGuid().ToString()) + "\",\"target\":" + target + "}";
            string Ref(string kind, string schema = "dbo", string? name = "Orders") => "{\"kind\":\"" + kind + "\",\"database\":\"Sales\",\"schema\":\"" + schema + "\"" + (name is null ? "" : ",\"name\":\"" + name + "\"") + "}";
            var codes = new[]
            {
                await Code(Body(Ref("table"), connection: "x")),
                await Code(Body(Ref("table"), request: "x")),
                await Code(Body("{\"kind\":\"user\",\"database\":\"Sales\",\"name\":\"u\"}")),
                await Code(Body("{\"kind\":\"column\",\"database\":\"Sales\",\"parent\":{\"kind\":\"table\",\"schema\":\"dbo\",\"name\":\"T\"},\"name\":\"c\"}")),
                await Code(Body(Ref("table", name: null))),
                await Code(Body(Ref("view", name: new string('v', 129)))),
                await Code(Body(Ref("view", schema: new string('s', 129)))),
                await Code(Body("{\"kind\":\"table\",\"database\":\"Sales\",\"schema\":\"dbo\",\"name\":\"Orders\",\"extra\":1}")),
                await Code(Body(Ref("procedure", name: new string('p', 128))))
            };
            async Task<string> Dependencies(string body)
            {
                try { await sql.DispatchAsync("explorer.peekDependencies", JsonDocument.Parse(body).RootElement, Json); return "ok"; }
                catch (RequestException error) { return error.Code; }
            }
            var peeks = new[]
            {
                await Code(Body("{\"kind\":\"database\",\"name\":\"Sales\"}")), await Code(Body("{\"kind\":\"login\",\"name\":\"sa\"}")), await Code(Body(Ref("synonym"))),
                await Code(Body("{\"kind\":\"index\",\"database\":\"Sales\",\"parent\":{\"kind\":\"table\",\"schema\":\"dbo\",\"name\":\"T\"},\"name\":\"IX\"}")),
                await Code(Body("{\"kind\":\"index\",\"database\":\"Sales\",\"parent\":{\"kind\":\"procedure\",\"schema\":\"dbo\",\"name\":\"P\"},\"name\":\"IX\"}")),
                await Code(Body("{\"kind\":\"key\",\"database\":\"Sales\",\"parent\":{\"kind\":\"table\",\"schema\":\"dbo\",\"name\":\"T\"},\"name\":\"PK_T\"}")),
                await Code(Body("{\"kind\":\"key\",\"database\":\"Sales\",\"parent\":{\"kind\":\"view\",\"schema\":\"dbo\",\"name\":\"V\"},\"name\":\"PK_V\"}")),
                await Code(Body("{\"kind\":\"constraint\",\"database\":\"Sales\",\"parent\":{\"kind\":\"table\",\"schema\":\"dbo\",\"name\":\"T\"},\"name\":\"CK_T\"}")),
                await Code(Body("{\"kind\":\"constraint\",\"database\":\"Sales\",\"parent\":{\"kind\":\"tableType\",\"schema\":\"dbo\",\"name\":\"TT\"},\"name\":\"CK_TT\"}")),
                await Code(Body("{\"kind\":\"serverTrigger\",\"name\":\"t\"}"))
            };
            check(peeks.SequenceEqual(["NOT_CONNECTED", "NOT_CONNECTED", "NOT_CONNECTED", "NOT_CONNECTED", "INVALID_PARAMS", "NOT_CONNECTED", "INVALID_PARAMS", "NOT_CONNECTED", "NOT_CONNECTED", "NOT_CONNECTED"]),
                "explorer.peek takes a database, a login, a synonym, an index/key/constraint below a valid parent and a server trigger, and refuses invalid parents, before the connection: " + string.Join(", ", peeks));
            var dependencies = new[]
            {
                await Dependencies(Body("{\"kind\":\"login\",\"name\":\"sa\"}")), await Dependencies(Body("{\"kind\":\"database\",\"name\":\"Sales\"}")),
                await Dependencies(Body("{\"kind\":\"index\",\"database\":\"Sales\",\"parent\":{\"kind\":\"table\",\"schema\":\"dbo\",\"name\":\"T\"},\"name\":\"IX\"}")),
                await Dependencies(Body("{\"kind\":\"key\",\"database\":\"Sales\",\"parent\":{\"kind\":\"table\",\"schema\":\"dbo\",\"name\":\"T\"},\"name\":\"PK_T\"}")),
                await Dependencies(Body("{\"kind\":\"constraint\",\"database\":\"Sales\",\"parent\":{\"kind\":\"table\",\"schema\":\"dbo\",\"name\":\"T\"},\"name\":\"CK_T\"}")),
                await Dependencies(Body(Ref("synonym"))), await Dependencies(Body(Ref("sequence")))
            };
            check(dependencies.SequenceEqual(["INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "NOT_CONNECTED", "NOT_CONNECTED"]),
                "explorer.peekDependencies refuses the kinds without the tab (a login, a database, an index, a key, a constraint) and takes a synonym and a sequence: " + string.Join(", ", dependencies));
            async Task<string> Level(string target, string direction)
            {
                var body = "{\"connectionId\":\"" + Guid.NewGuid() + "\",\"requestId\":\"" + Guid.NewGuid() + "\",\"target\":" + target + direction + "}";
                try { await sql.DispatchAsync("explorer.dependencies", JsonDocument.Parse(body).RootElement, Json); return "ok"; }
                catch (RequestException error) { return error.Code; }
                catch (JsonException) { return "JSON"; }
            }
            var trigger = "{\"kind\":\"trigger\",\"database\":\"Sales\",\"parent\":{\"kind\":\"view\",\"schema\":\"dbo\",\"name\":\"V\"},\"name\":\"tr\"}";
            var tree = new[]
            {
                await Level(Ref("table"), ",\"direction\":\"uses\""), await Level(Ref("type"), ",\"direction\":\"usedBy\""), await Level(trigger, ",\"direction\":\"usedBy\""),
                await Level(Ref("table"), ",\"direction\":\"sideways\""), await Level(Ref("table"), ",\"direction\":\"" + new string('u', 5000) + "\""), await Level(Ref("table"), ""),
                await Level("{\"kind\":\"login\",\"name\":\"sa\"}", ",\"direction\":\"uses\""), await Level(Ref("view", name: new string('v', 129)), ",\"direction\":\"uses\""),
                await Level(Ref("table"), ",\"direction\":\"uses\",\"depth\":2")
            };
            check(sql.Methods.Contains("explorer.dependencies") && sql.LaneOf("explorer.dependencies") == RequestLane.Explorer
                && tree.SequenceEqual(["NOT_CONNECTED", "NOT_CONNECTED", "NOT_CONNECTED", "INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "JSON"]),
                "HELLO lists explorer.dependencies on the explorer lane; it takes a table, a type and a trigger below a view each way, and refuses another or a missing direction, "
                + "a kind without the Dependencies tab, a name past sysname and any other field before the connection: " + string.Join(", ", tree));
            async Task<string> Page(string target, string offset)
            {
                var body = "{\"connectionId\":\"" + Guid.NewGuid() + "\",\"requestId\":\"" + Guid.NewGuid() + "\",\"target\":" + target + offset + "}";
                try { await sql.DispatchAsync("explorer.peekDefinition", JsonDocument.Parse(body).RootElement, Json); return "ok"; }
                catch (RequestException error) { return error.Code; }
                catch (JsonException) { return "JSON"; }
            }
            var pages = new[]
            {
                await Page(Ref("procedure"), ",\"offset\":1000000"), await Page(Ref("view"), ",\"offset\":134217727"),
                await Page("{\"kind\":\"trigger\",\"database\":\"Sales\",\"parent\":{\"kind\":\"table\",\"schema\":\"dbo\",\"name\":\"T\"},\"name\":\"tr\"}", ",\"offset\":5"),
                await Page("{\"kind\":\"serverTrigger\",\"name\":\"t\"}", ",\"offset\":5"),
                await Page(Ref("table"), ",\"offset\":5"), await Page(Ref("synonym"), ",\"offset\":5"), await Page(Ref("procedure"), ",\"offset\":0"),
                await Page(Ref("procedure"), ",\"offset\":134217728"), await Page(Ref("procedure"), ""), await Page(Ref("procedure"), ",\"offset\":5,\"take\":5")
            };
            check(sql.Methods.Contains("explorer.peekDefinition") && sql.LaneOf("explorer.peekDefinition") == RequestLane.Explorer
                && pages.SequenceEqual(["NOT_CONNECTED", "NOT_CONNECTED", "NOT_CONNECTED", "NOT_CONNECTED", "INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "JSON"]),
                "HELLO lists explorer.peekDefinition on the explorer lane; it takes a module kind's offset past the first code unit and below the longest text, and refuses "
                + "a table, a synonym, offset 0 or the longest text, a missing offset (read as 0) and any other field before the connection: " + string.Join(", ", pages));
            string removed;
            try { await sql.DispatchAsync("explorer.peekRows", JsonDocument.Parse(Body(Ref("table"))).RootElement, Json); removed = "ok"; }
            catch (RequestException error) { removed = error.Code; }
            check(!sql.Methods.Contains("explorer.peekRows") && removed == "METHOD_NOT_FOUND",
                "HELLO no longer lists explorer.peekRows (Preview Rows runs through query.execute), and the backend refuses it as unknown: " + removed);
            check(sql.Methods.Contains("explorer.peek") && sql.LaneOf("explorer.peek") == RequestLane.Explorer
                && codes.SequenceEqual(["INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "INVALID_PARAMS", "JSON", "NOT_CONNECTED"]),
                "HELLO lists explorer.peek on the explorer lane, and it refuses bad ids, kinds Peek does not describe, missing fields and names past 128 before the connection: " + string.Join(", ", codes));
        }

        var host = new ExplorerChecks.FakeHost();
        using var service = new ExplorerService(host);
        var target = new ObjectRefDto("procedure", "Sales", "dbo", "Refresh");
        var failed = await service.PeekAsync(new PeekArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), target), CancellationToken.None);
        check(failed is { Error.Retryable: true, Facts.Count: 0, Definition: null } && host.Connections == 1 && service.RunningCount == 0,
            "a peek that cannot reach the server is a retryable error value with no facts, and unregisters: " + failed.Error?.Code);
        var json = JsonSerializer.Serialize(failed, Json);
        check(json.StartsWith("{\"facts\":{},\"elapsedMs\":", StringComparison.Ordinal) && json.Contains("\"error\":{\"code\":") && !json.Contains("definition"),
            "a failed peek serializes as facts, elapsedMs and error, without a definition");
        var shaped = JsonSerializer.Serialize(new PeekResult(new() { ["schema"] = "dbo", ["rowCount"] = 3L, ["temporal"] = null, ["systemObject"] = false }, 4, "CREATE VIEW v AS SELECT 1", 2_000_001, 1_794_486_615_123), Json);
        check(shaped == "{\"facts\":{\"schema\":\"dbo\",\"rowCount\":3,\"temporal\":null,\"systemObject\":false},\"elapsedMs\":4,\"definition\":\"CREATE VIEW v AS SELECT 1\",\"definitionLength\":2000001,\"definitionStamp\":1794486615123}",
            "a peek reply keeps null facts and drops the members it does not have: " + shaped);
        var listed = JsonSerializer.Serialize(new PeekResult(new() { ["disabled"] = false }, 1, Lists: new() { ["serverRoles"] = new([["sysadmin", true]]), ["userMapping"] = new([], Unread: 2) },
            Refused: ["usage"]), Json);
        check(listed == "{\"facts\":{\"disabled\":false},\"elapsedMs\":1,\"lists\":{\"serverRoles\":{\"rows\":[[\"sysadmin\",true]]},\"userMapping\":{\"rows\":[],\"unread\":2}},\"refused\":[\"usage\"]}",
            "a peek reply carries its lists by id, and the groups the login was refused: " + listed);
        var linked = JsonSerializer.Serialize(new PeekDependenciesResult([new("Orders", "dbo", Kind: "table", ForeignKey: true), new("Remote", "dbo", "Other", "LINKED")], [], 1, UsedByTruncated: true), Json);
        check(linked == "{\"uses\":[{\"name\":\"Orders\",\"schema\":\"dbo\",\"kind\":\"table\",\"foreignKey\":true},{\"name\":\"Remote\",\"schema\":\"dbo\",\"database\":\"Other\",\"server\":\"LINKED\"}],\"usedBy\":[],\"elapsedMs\":1,\"usedByTruncated\":true}",
            "a dependencies reply keeps only the fields each dependency has: " + linked);
        var failedDependencies = await service.PeekDependenciesAsync(new PeekArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), target), CancellationToken.None);
        check(failedDependencies is { Error.Retryable: true, Uses.Count: 0, UsedBy.Count: 0 } && service.RunningCount == 0,
            "a dependencies read that cannot reach the server is a retryable error value with empty lists, and unregisters: " + failedDependencies.Error?.Code);
        using (var cancelled = new CancellationTokenSource())
        {
            cancelled.Cancel();
            var before = host.Connections;
            try { await service.PeekAsync(new PeekArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), target), cancelled.Token); check(false, "a cancelled peek runs"); }
            catch (OperationCanceledException) { check(host.Connections == before && service.RunningCount == 0, "a peek cancelled before it runs opens nothing and is unregistered"); }
        }
    }
}
