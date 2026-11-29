using Varia.Backend.Explorer;

namespace Varia.Backend.Search;

/// <summary>
/// The object index's constant SQL: one listing of the databases to index and one server batch, read on the server's connection,
/// and one batch per database, run in it through <c>QUOTENAME(@db).sys.sp_executesql</c> (or directly on a connection already in
/// it, on Azure SQL Database). Catalog views only, joined for names; no metadata built-ins (they ignore the isolation level and
/// wait out the lock timeout behind uncommitted DDL), no values in the text. SQL Server's metadata visibility leaves out what the login may not see, and
/// sys.sql_modules shows a NULL definition where it may not VIEW DEFINITION, so the index holds only what Object Explorer and
/// Script As could show. Every kind Object Explorer lists is indexed, but the SSIS Catalog's (read from SSISDB on its own pool).
/// </summary>
internal static class ObjectSearchSql
{
    /// <summary>Browsing's own prologue: READ UNCOMMITTED, LOCK_TIMEOUT 5000, DEADLOCK_PRIORITY LOW.</summary>
    public const string Prologue = CatalogSql.Prologue;

    /// <summary>Online databases the login may open, but tempdb and snapshots (which repeat their source), by name.</summary>
    public const string Databases = "SELECT d.name FROM sys.databases AS d WHERE d.state = 0 AND d.database_id <> 2 AND d.source_database_id IS NULL"
        + " AND HAS_DBACCESS(d.name) = 1 ORDER BY d.name;";

    /// <summary>Runs @stmt in @db, whose name reaches T-SQL only through QUOTENAME.</summary>
    public const string ModuleCall = "DECLARE @module nvarchar(300) = QUOTENAME(@db) + N'.sys.sp_executesql';\nEXEC @module @stmt;";

    /// <summary>As <see cref="ModuleCall"/>, passing @ids (a JSON array of object ids) on to @stmt: a selective re-read (<see cref="Batch"/>'s only).</summary>
    public const string ModuleCallIds = "DECLARE @module nvarchar(300) = QUOTENAME(@db) + N'.sys.sp_executesql';\nEXEC @module @stmt, N'@ids nvarchar(max)', @ids;";

    /// <summary>Runs a fingerprint under READ COMMITTED (the catalog batches read uncommitted): it waits on DDL still open, and a
    /// wait past the prologue's lock timeout fails it, so a fingerprint never counts a change that may yet roll back.</summary>
    internal const string Committed = "SET TRANSACTION ISOLATION LEVEL READ COMMITTED;\n";

    /// <summary>The object ids a selective re-read names (OPENJSON, so only in a database at compatibility level 130 or more). Typed
    /// through WITH: beside an OR, OPENJSON's untyped value is read again for every row it filters (seconds for a few thousand ids).</summary>
    internal const string Only = "(SELECT j.id FROM OPENJSON(@ids) WITH (id int '$') AS j)";

    /// <summary>The one literal <see cref="Only"/> adds: the JSON path of each id.</summary>
    private static readonly IReadOnlySet<string> OnlyLiterals = new HashSet<string>(StringComparer.Ordinal) { "'$'" };
    /// <summary>The table types' own object ids: a selective re-read reads every table type again, with its columns, keys and indexes.</summary>
    internal const string TableTypeIds = "(SELECT tt.type_table_object_id FROM sys.table_types AS tt)";

    /// <summary>The database DDL triggers, which sys.objects (and so no listing) holds: a selective read reads them whole, as the
    /// batch's trigger result set does, definitions included.</summary>
    internal const string DdlTriggerIds = "(SELECT tr.object_id FROM sys.triggers AS tr WHERE tr.parent_class = 0)";

    /// <summary>The sys.objects types the index lists, as Object Explorer's folders do: tables (and external tables), views,
    /// procedures (T-SQL, CLR, extended and replication-filter), functions, synonyms, sequences, rules, stand-alone defaults and
    /// security policies, and the children kept with their table or view: DML triggers, keys and constraints.</summary>
    internal const string ObjectTypes = "'U', 'ET', 'V', 'P', 'PC', 'X', 'RF', 'FN', 'FS', 'IF', 'TF', 'FT', 'AF', 'SN', 'SO', 'TR', 'R', 'D', 'SP', 'C', 'F', 'PK', 'UQ', 'EC'";

    /// <summary>The resource database's object types: its sys and INFORMATION_SCHEMA views, procedures and functions.</summary>
    internal const string ResourceTypes = "'U', 'V', 'P', 'PC', 'X', 'RF', 'FN', 'FS', 'IF', 'TF', 'FT', 'AF'";

    /// <summary>
    /// The server's own objects, in this order: every database (all states, snapshots and tempdb too, as the Databases folders
    /// list them), then, on box editions and Managed Instance (whose Security and Server Objects folders Object Explorer serves),
    /// the logins and server roles, the other named server objects by a two-letter code, the server DDL triggers, and with
    /// <paramref name="definitions"/> their definitions.
    /// </summary>
    public static string Server(bool box, bool definitions) =>
        "SELECT d.name, d.create_date, CONVERT(bit, CASE WHEN d.database_id <= 4 OR d.is_distributor = 1 THEN 1 ELSE 0 END),"
        + " CONVERT(bit, CASE WHEN d.source_database_id IS NULL THEN 0 ELSE 1 END) FROM sys.databases AS d ORDER BY d.name;\n"
        + (box
            ? "SELECT p.principal_id, p.name, p.type, p.modify_date, p.is_fixed_role FROM sys.server_principals AS p"
                + " WHERE p.type IN ('S', 'U', 'G', 'C', 'K', 'E', 'X', 'R') ORDER BY p.principal_id;\n"
                + "SELECT 'CR', c.name, c.modify_date FROM sys.credentials AS c"
                + " UNION ALL SELECT 'CP', cp.name, CONVERT(datetime, NULL) FROM sys.cryptographic_providers AS cp"
                + " UNION ALL SELECT 'AU', a.name, a.modify_date FROM sys.server_audits AS a"
                + " UNION ALL SELECT 'SA', sa.name, sa.modify_date FROM sys.server_audit_specifications AS sa"
                + " UNION ALL SELECT 'BD', b.name, CONVERT(datetime, NULL) FROM sys.backup_devices AS b"
                + " UNION ALL SELECT 'LS', s.name, s.modify_date FROM sys.servers AS s WHERE s.server_id > 0 AND s.is_linked = 1;\n"
                + "SELECT t.object_id, t.name, t.modify_date, t.is_ms_shipped FROM sys.server_triggers AS t ORDER BY t.object_id;\n"
                + (definitions ? "SELECT m.object_id, m.definition FROM sys.server_sql_modules AS m WHERE m.definition IS NOT NULL ORDER BY m.object_id;\n" : "")
            : "");

    /// <summary>
    /// SQL Server Agent's named objects, run in msdb through <see cref="ModuleCall"/> where Agent runs, apart from the server batch
    /// so a refusal skips only Agent kinds. Each row starts with a two-letter code. Only where msdb lets the login read them: the
    /// jobs it may see (sysjobs_view filters by role; a login in no Agent role may not read it, and gets no jobs rather than an
    /// error), then the alerts and operators (SQLAgentOperatorRole or sysadmin). Proxies, proxy subsystems and error logs are not
    /// indexed: subsystems and archives are groupings rather than named objects, and proxies list below each subsystem they serve.
    /// </summary>
    public const string Agent = "IF HAS_PERMS_BY_NAME(N'dbo.sysjobs_view', N'OBJECT', N'SELECT') = 1 SELECT 'AJ', j.name, j.date_modified FROM dbo.sysjobs_view AS j;\n"
        + "IF HAS_PERMS_BY_NAME(N'dbo.sysalerts', N'OBJECT', N'SELECT') = 1 AND HAS_PERMS_BY_NAME(N'dbo.sysoperators', N'OBJECT', N'SELECT') = 1"
        + " SELECT 'AA', a.name FROM dbo.sysalerts AS a UNION ALL SELECT 'AO', o.name FROM dbo.sysoperators AS o;\n";
    /// <summary>The Agent batch's literals.</summary>
    public static readonly IReadOnlySet<string> AgentLiterals = new HashSet<string>(StringComparer.Ordinal) { "N'dbo.sysjobs_view'", "N'dbo.sysalerts'", "N'dbo.sysoperators'", "N'OBJECT'", "N'SELECT'" };

    /// <summary>
    /// One database's batch, in its order:
    /// <list type="number">
    /// <item>the objects of <see cref="ObjectTypes"/>, each with its parent's id (a child's table or view), whether it is a system
    /// one (Microsoft-shipped, or a database diagrams support object, as Object Explorer's System folders decide), and for a table
    /// or view the folder variant it is listed in (FileTables, External Tables, Graph Tables, Dropped Ledger, or under its
    /// temporal or ledger table, whose id comes last);</item>
    /// <item>the user-defined types, with a table type's own object id, which its columns, keys and indexes name;</item>
    /// <item>the other named database objects (principals, schemas, assemblies, keys, certificates, storage and external
    /// resources, XML schema collections) by a two-letter code;</item>
    /// <item>the database DDL triggers; the plan guides (with their query text);</item>
    /// <item>with <paramref name="children"/>, the database's types (system and user-defined), the columns Object Explorer shows
    /// with their type, length, precision, scale, ordinal and flags (and a computed column's expression), indexes with their ids,
    /// statistics, parameters with their types (and a scalar function's return type as parameter 0), then the editor's key
    /// metadata: each index's columns in key order, which index each primary or unique key is, and each foreign key's column
    /// pairs and referenced table, each by its object's id;</item>
    /// <item>with <paramref name="definitions"/>, the module, check and default constraint definitions by object id;</item>
    /// <item>whether the database's catalog collation is case sensitive and whether it tells i from I (<see cref="CaseSensitive"/>).</item>
    /// </list>
    /// Every object of the database's own catalog is listed, Microsoft-shipped ones too (master's spt_ tables, msdb's procedures).
    /// The resource database's sys and INFORMATION_SCHEMA objects, the same in every database, are not in sys.objects: the
    /// <see cref="ResourceObjects"/> read lists them once per server build. Text columns come last in their rows and
    /// definitions in id order, so a reader with sequential access reads each one only as far as the index keeps it.
    /// </summary>
    public static string Batch(SqlRender r, bool definitions, bool children = true, bool only = false) =>
        "SELECT o.object_id, s.name, o.name, o.type, o.modify_date, o.parent_object_id,"
        + " CONVERT(bit, CASE WHEN o.is_ms_shipped = 1 OR ep.major_id IS NOT NULL THEN 1 ELSE 0 END),"
        + " CONVERT(tinyint, CASE WHEN " + r.Col(16, "t.ledger_type", "CONVERT(tinyint, 0)") + " = 1 AND " + r.Col(16, "t.is_dropped_ledger_table", "CONVERT(bit, 0)") + " = 1 THEN 8"
        + " WHEN " + r.Col(16, "t.ledger_type", "CONVERT(tinyint, 0)") + " = 1 THEN 7 WHEN " + r.Col(13, "t.temporal_type", "CONVERT(tinyint, 0)") + " = 1 THEN 6"
        + " WHEN t.is_filetable = 1 THEN 1 WHEN " + r.Col(13, "t.is_external", "CONVERT(bit, 0)") + " = 1 THEN 2"
        + " WHEN " + r.Col(14, "t.is_node", "CONVERT(bit, 0)") + " = 1 THEN 3 WHEN " + r.Col(14, "t.is_edge", "CONVERT(bit, 0)") + " = 1 THEN 4"
        + " WHEN " + r.Col(16, "t.is_dropped_ledger_table", "CONVERT(bit, 0)") + " = 1 OR " + r.Col(16, "v.is_dropped_ledger_view", "CONVERT(bit, 0)") + " = 1 THEN 5 ELSE 0 END),"
        + " " + r.Col(13, "cur.object_id", "CONVERT(int, NULL)") + ", " + RowChecksum
        + " FROM sys.objects AS o JOIN sys.schemas AS s ON s.schema_id = o.schema_id"
        + " LEFT JOIN sys.tables AS t ON t.object_id = o.object_id LEFT JOIN sys.views AS v ON v.object_id = o.object_id"
        + (r.Band >= 13 ? " LEFT JOIN sys.tables AS cur ON cur.history_table_id = o.object_id" : "")
        + " LEFT JOIN sys.extended_properties AS ep ON ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = N'microsoft_database_tools_support'"
        + StatsChecksums
        + " WHERE o.type IN (" + ObjectTypes + ")" + (only ? " AND (o.object_id IN " + Only + " OR o.parent_object_id IN " + TableTypeIds + ")" : "") + " ORDER BY o.object_id;\n"
        + "SELECT t.user_type_id, s.name, t.name, t.is_table_type, t.is_assembly_type, tt.type_table_object_id FROM sys.types AS t JOIN sys.schemas AS s ON s.schema_id = t.schema_id"
        + " LEFT JOIN sys.table_types AS tt ON tt.user_type_id = t.user_type_id WHERE t.is_user_defined = 1 ORDER BY t.user_type_id;\n"
        + NamedObjects(r) + ";\n"
        + "SELECT tr.object_id, tr.name, tr.modify_date, tr.is_ms_shipped FROM sys.triggers AS tr WHERE tr.parent_class = 0 ORDER BY tr.object_id;\n"
        + "SELECT g.name, g.modify_date" + (definitions ? ", g.query_text" : "") + " FROM sys.plan_guides AS g ORDER BY g.plan_guide_id;\n"
        + (children
            ? Types(userDefined: true)
                + "SELECT c.object_id, c.name, " + TypedColumns(r.VectorDimensions) + (definitions ? ", cc.definition" : "") + " FROM sys.columns AS c"
                + (definitions ? " LEFT JOIN sys.computed_columns AS cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id" : "")
                + " WHERE " + ExplorerQueries.ColumnVisibility(r) + (only ? " AND (c.object_id IN " + Only + " OR c.object_id IN " + TableTypeIds + ")" : "") + " ORDER BY c.object_id, c.column_id;\n"
                + "SELECT i.object_id, i.name, i.type, i.index_id FROM sys.indexes AS i WHERE i.type > 0 AND i.is_hypothetical = 0 AND i.name IS NOT NULL"
                + (only ? " AND (i.object_id IN " + Only + " OR i.object_id IN " + TableTypeIds + ")" : "") + " ORDER BY i.object_id, i.index_id;\n"
                + "SELECT st.object_id, st.name FROM sys.stats AS st WHERE st.auto_created = 0" + (only ? " AND st.object_id IN " + Only : "") + " ORDER BY st.object_id, st.stats_id;\n"
                + "SELECT p.object_id, p.name, " + TypedParameters(r.VectorDimensions) + " FROM sys.parameters AS p" + (only ? " WHERE p.object_id IN " + Only : "") + " ORDER BY p.object_id, p.parameter_id;\n"
                + "SELECT ic.object_id, ic.index_id, ic.column_id, ic.is_descending_key, ic.is_included_column FROM sys.index_columns AS ic"
                + " WHERE NOT (ic.key_ordinal = 0 AND ic.is_included_column = 0 AND ic.partition_ordinal > 0)" + (only ? " AND (ic.object_id IN " + Only + " OR ic.object_id IN " + TableTypeIds + ")" : "")
                + " ORDER BY ic.object_id, ic.index_id, ic.is_included_column, ic.key_ordinal, ic.index_column_id;\n"
                + "SELECT kc.object_id, kc.parent_object_id, kc.unique_index_id FROM sys.key_constraints AS kc"
                + (only ? " WHERE kc.parent_object_id IN " + Only + " OR kc.parent_object_id IN " + TableTypeIds : "") + " ORDER BY kc.object_id;\n"
                + "SELECT fk.constraint_object_id, fk.parent_column_id, fk.referenced_object_id, fk.referenced_column_id FROM sys.foreign_key_columns AS fk"
                + (only ? " WHERE fk.parent_object_id IN " + Only : "") + " ORDER BY fk.constraint_object_id, fk.constraint_column_id;\n"
            : "")
        + (definitions
            ? "SELECT m.object_id, m.definition FROM sys.sql_modules AS m WHERE m.definition IS NOT NULL"
                + (only ? " AND (m.object_id IN " + Only + " OR m.object_id IN " + DdlTriggerIds + ")" : "")
                + " UNION ALL SELECT cc.object_id, cc.definition FROM sys.check_constraints AS cc WHERE cc.definition IS NOT NULL"
                + (only ? " AND (cc.parent_object_id IN " + Only + " OR cc.parent_object_id IN " + TableTypeIds + ")" : "")
                + " UNION ALL SELECT dc.object_id, dc.definition FROM sys.default_constraints AS dc WHERE dc.definition IS NOT NULL"
                + (only ? " AND (dc.parent_object_id IN " + Only + " OR dc.parent_object_id IN " + TableTypeIds + ")" : "") + " ORDER BY object_id;\n"
            : "")
        + CaseSensitive;


    /// <summary>The database's other named objects (<see cref="Batch"/>'s third result set, without its terminator): code, schema,
    /// name, modify date and whether it is a system one.</summary>
    internal static string NamedObjects(SqlRender r) =>
        "SELECT 'US', CONVERT(sysname, NULL), dp.name, dp.modify_date, CONVERT(bit, CASE WHEN dp.principal_id BETWEEN 2 AND 4 THEN 1 ELSE 0 END) FROM sys.database_principals AS dp"
        + " WHERE dp.type IN ('S', 'U', 'G', 'E', 'X', 'C', 'K')"
        + " UNION ALL SELECT 'RL', NULL, dp.name, dp.modify_date, CONVERT(bit, CASE WHEN dp.is_fixed_role = 1 OR dp.principal_id = 0 THEN 1 ELSE 0 END) FROM sys.database_principals AS dp WHERE dp.type = 'R'"
        + " UNION ALL SELECT 'AR', NULL, dp.name, dp.modify_date, CONVERT(bit, 0) FROM sys.database_principals AS dp WHERE dp.type = 'A'"
        + " UNION ALL SELECT 'SC', NULL, sc.name, NULL, CONVERT(bit, CASE WHEN sc.schema_id BETWEEN 2 AND 4 OR sc.schema_id >= 16384 THEN 1 ELSE 0 END) FROM sys.schemas AS sc"
        + " UNION ALL SELECT 'AS', NULL, a.name, a.modify_date, CONVERT(bit, CASE WHEN a.is_user_defined = 1 THEN 0 ELSE 1 END) FROM sys.assemblies AS a"
        + " UNION ALL SELECT 'AK', NULL, k.name, NULL, CONVERT(bit, 0) FROM sys.asymmetric_keys AS k"
        + " UNION ALL SELECT 'CE', NULL, c.name, NULL, CONVERT(bit, 0) FROM sys.certificates AS c"
        + " UNION ALL SELECT 'SK', NULL, k.name, k.modify_date, CONVERT(bit, CASE WHEN k.symmetric_key_id = 101 THEN 1 ELSE 0 END) FROM sys.symmetric_keys AS k"
        + (r.Band >= 13
            ? " UNION ALL SELECT 'CM', NULL, k.name, k.modify_date, CONVERT(bit, 0) FROM sys.column_master_keys AS k"
                + " UNION ALL SELECT 'CK', NULL, k.name, k.modify_date, CONVERT(bit, 0) FROM sys.column_encryption_keys AS k"
                + " UNION ALL SELECT 'DS', NULL, e.name, NULL, CONVERT(bit, 0) FROM sys.external_data_sources AS e"
                + " UNION ALL SELECT 'FF', NULL, f.name, NULL, CONVERT(bit, 0) FROM sys.external_file_formats AS f"
            : "")
        + " UNION ALL SELECT 'DA', NULL, a.name, a.modify_date, CONVERT(bit, 0) FROM sys.database_audit_specifications AS a"
        + " UNION ALL SELECT 'FC', NULL, c.name, NULL, CONVERT(bit, 0) FROM sys.fulltext_catalogs AS c"
        + " UNION ALL SELECT 'FL', NULL, sl.name, sl.modify_date, CONVERT(bit, 0) FROM sys.fulltext_stoplists AS sl"
        + " UNION ALL SELECT 'PS', NULL, ps.name, NULL, CONVERT(bit, 0) FROM sys.partition_schemes AS ps"
        + " UNION ALL SELECT 'PF', NULL, pf.name, pf.modify_date, CONVERT(bit, 0) FROM sys.partition_functions AS pf"
        + " UNION ALL SELECT 'PL', NULL, sp.name, sp.modify_date, CONVERT(bit, 0) FROM sys.registered_search_property_lists AS sp"
        + " UNION ALL SELECT 'XS', xs.name, x.name, x.modify_date, CONVERT(bit, 0) FROM sys.xml_schema_collections AS x JOIN sys.schemas AS xs ON xs.schema_id = x.schema_id"
        + " WHERE x.xml_collection_id > 1";

    /// <summary>A sys.objects row's own checksum beside its id, parent and date: what a rename, a schema transfer, a type change or
    /// a statistic created, renamed or dropped on it (CREATE STATISTICS leaves the table's date as it was) changes even where the date
    /// stays (<see cref="Listing"/>, and the last column of <see cref="Batch"/>'s first result set), over <see cref="StatsChecksums"/>.</summary>
    internal const string RowChecksum = "BINARY_CHECKSUM(o.name, o.schema_id, o.type, sk.c)";

    /// <summary>Each object's statistics (those the index keeps: not auto-created) as one checksum, joined to sys.objects as sk.</summary>
    internal const string StatsChecksums = " LEFT JOIN (SELECT sx.object_id, CHECKSUM_AGG(BINARY_CHECKSUM(sx.stats_id, sx.name)) FROM sys.stats AS sx WHERE sx.auto_created = 0 GROUP BY sx.object_id)"
        + " AS sk (object_id, c) ON sk.object_id = o.object_id";

    /// <summary>
    /// What tells whether a saved database still stands for the one the login sees now (<see cref="SqlSync"/>), one row: the
    /// database's identity (its id, when it was created or restored, its Service Broker GUID and a checksum of its collation, which
    /// decides how names compare), its compatibility level (a selective re-read needs 130 for OPENJSON), then counts, latest dates
    /// and checksums of everything a database's batch reads: the indexed sys.objects rows (by id, parent, date, name, schema and
    /// type), the other named objects, the user-defined types, the database DDL triggers, the plan guides and the statistics the index keeps. Only what the login
    /// may see is counted. No row where sys.databases does not show the database to the login. Each row is hashed on its own
    /// (<see cref="RowHash"/>) and the hashes summed: BINARY_CHECKSUM and CHECKSUM_AGG are exclusive ors, under which two rows
    /// trading a value (two types swapping names) cancel out.
    /// </summary>
    public static string Fingerprint(SqlRender r) =>
        "SELECT d.database_id, d.create_date, d.service_broker_guid, CHECKSUM(d.collation_name), d.compatibility_level,"
        + " ob.n, ob.m, ob.c, nm.n, nm.c, ty.n, ty.c, tr.n, tr.m, tr.c, pg.n, pg.m, pg.c, ss.n, ss.c FROM sys.databases AS d"
        + " CROSS JOIN (SELECT COUNT_BIG(*), MAX(o.modify_date), SUM(" + RowHash("o.object_id", "o.parent_object_id", Date("o.modify_date"), "o.name", "o.schema_id", "o.type") + ")"
        + " FROM sys.objects AS o WHERE o.type IN (" + ObjectTypes + ")) AS ob (n, m, c)"
        + " CROSS JOIN (SELECT COUNT_BIG(*), SUM(" + RowHash("u.k", "u.s", "u.n", Date("u.d"), "u.f") + ") FROM (" + NamedObjects(r) + ") AS u (k, s, n, d, f)) AS nm (n, c)"
        // A type dropped and created again keeps its user_type_id: a table type's object id, and an alias type's base type and
        // size, tell the new one apart (no table type is in sys.objects' aggregate).
        + " CROSS JOIN (SELECT COUNT_BIG(*), SUM(" + RowHash("t.user_type_id", "t.name", "t.schema_id", "t.is_table_type", "t.is_assembly_type", "tt.type_table_object_id",
            "t.system_type_id", "t.max_length", "t.precision", "t.scale") + ")"
        + " FROM sys.types AS t LEFT JOIN sys.table_types AS tt ON tt.user_type_id = t.user_type_id WHERE t.is_user_defined = 1) AS ty (n, c)"
        + " CROSS JOIN (SELECT COUNT_BIG(*), MAX(tr.modify_date), SUM(" + RowHash("tr.object_id", "tr.name", Date("tr.modify_date"), "tr.is_ms_shipped") + ")"
        + " FROM sys.triggers AS tr WHERE tr.parent_class = 0) AS tr (n, m, c)"
        + " CROSS JOIN (SELECT COUNT_BIG(*), MAX(g.modify_date), SUM(" + RowHash("g.plan_guide_id", "g.name", Date("g.modify_date")) + ") FROM sys.plan_guides AS g) AS pg (n, m, c)"
        + " CROSS JOIN (SELECT COUNT_BIG(*), SUM(" + RowHash("sx.object_id", "sx.stats_id", "sx.name") + ") FROM sys.stats AS sx WHERE sx.auto_created = 0) AS ss (n, c)"
        + " WHERE d.database_id = DB_ID();\n";

    /// <summary>One row's hash for <see cref="Fingerprint"/> to sum: the first four bytes of SHA-256 over its fields (text through
    /// CONCAT, dates through <see cref="Date"/>), as a bigint.</summary>
    private static string RowHash(params string[] fields) =>
        "CONVERT(bigint, CONVERT(binary(4), HASHBYTES('SHA2_256', CONCAT(" + string.Join(", N'|', ", fields) + "))))";

    // K6–K12's hardened texts (G-2), benched before the reads use them.

    // Each of the batch's counted result sets' FROM and WHERE (K11), shared by the batch and the post-read check (Verify), so the
    // check counts exactly the rows the batch streams.

    /// <summary>The plan guides' FROM.</summary>
    internal const string PlanGuidesFrom = " FROM sys.plan_guides AS g";

    /// <summary>The columns result set's FROM and WHERE: the computed column join only where definitions are read.</summary>
    internal static string ColumnsFrom(SqlRender r, bool definitions, bool only) =>
        " FROM sys.columns AS c" + (definitions ? " LEFT JOIN sys.computed_columns AS cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id" : "")
        + " WHERE " + ExplorerQueries.ColumnVisibility(r) + (only ? " AND (c.object_id IN " + Only + " OR c.object_id IN " + TableTypeIds + ")" : "");

    internal static string IndexesFrom(bool only) => " FROM sys.indexes AS i WHERE i.type > 0 AND i.is_hypothetical = 0 AND i.name IS NOT NULL"
        + (only ? " AND (i.object_id IN " + Only + " OR i.object_id IN " + TableTypeIds + ")" : "");

    internal static string ParametersFrom(bool only) => " FROM sys.parameters AS p" + (only ? " WHERE p.object_id IN " + Only : "");

    internal static string IndexColumnsFrom(bool only) => " FROM sys.index_columns AS ic WHERE NOT (ic.key_ordinal = 0 AND ic.is_included_column = 0 AND ic.partition_ordinal > 0)"
        + (only ? " AND (ic.object_id IN " + Only + " OR ic.object_id IN " + TableTypeIds + ")" : "");

    internal static string ForeignKeyColumnsFrom(bool only) => " FROM sys.foreign_key_columns AS fk" + (only ? " WHERE fk.parent_object_id IN " + Only : "");

    /// <summary>The definitions result set's three branches with <paramref name="modules"/>, <paramref name="checks"/> and
    /// <paramref name="defaults"/> as their select lists, without ORDER BY. No definition IS NOT NULL: testing a definition reads it
    /// (about 6 s over sys.sql_modules on the 300k-object database, docs/object-search.md), so the batch streams the rows whose
    /// definition the login may not see as NULL, which its reader skips, and the check counts them without touching a text.</summary>
    internal static string DefinitionsUnion(bool only, string modules, string checks, string defaults) =>
        "SELECT " + modules + " FROM sys.sql_modules AS m"
        + (only ? " WHERE m.object_id IN " + Only + " OR m.object_id IN " + DdlTriggerIds : "")
        + " UNION ALL SELECT " + checks + " FROM sys.check_constraints AS cc"
        + (only ? " WHERE cc.parent_object_id IN " + Only + " OR cc.parent_object_id IN " + TableTypeIds : "")
        + " UNION ALL SELECT " + defaults + " FROM sys.default_constraints AS dc"
        + (only ? " WHERE dc.parent_object_id IN " + Only + " OR dc.parent_object_id IN " + TableTypeIds : "");

    /// <summary>The most bytes one text's length counts for (K11): <see cref="DatabaseReader"/>'s 1,000,000-character cap.</summary>
    internal const int LengthCap = 2_000_000;

    /// <summary>A text's byte length, capped at <see cref="LengthCap"/>, as a bigint (NULL for NULL): the batch returns it just
    /// before each text, so a reader with sequential access reads it without streaming a text it skips or cuts.</summary>
    internal static string Length(string column) => "CONVERT(bigint, CASE WHEN DATALENGTH(" + column + ") > 2000000 THEN 2000000 ELSE DATALENGTH(" + column + ") END)";

    /// <summary>
    /// The post-read check (K11), one row run after the fingerprint that follows a read, under READ COMMITTED: the committed rows of
    /// each result set the batch of the same mode streams (<see cref="Batch"/> with <paramref name="definitions"/>,
    /// <paramref name="children"/> and <paramref name="only"/>), with exactly its FROM and WHERE, and with <paramref name="lengths"/>
    /// the capped byte lengths of its texts. In <see cref="SqlReadCounts"/>' order: plan guides (and their texts' bytes), then with
    /// children columns (and computed columns' bytes), indexes, parameters, index columns and foreign key columns, then with
    /// definitions the definitions (and their bytes). Bytes only where definitions are read.
    /// </summary>
    public static string Verify(SqlRender r, bool definitions, bool children, bool only, bool lengths)
    {
        var bytes = definitions && lengths;
        string Pair(string alias) => " AS " + alias + " (n" + (bytes ? ", b" : "") + ")";
        var parts = new List<string> { "(SELECT COUNT_BIG(*)" + (bytes ? ", SUM(" + Length("g.query_text") + ")" : "") + PlanGuidesFrom + ")" + Pair("pg") };
        var columns = new List<string> { "pg.n" };
        if (bytes) columns.Add("pg.b");
        if (children)
        {
            parts.Add("(SELECT COUNT_BIG(*)" + (bytes ? ", SUM(" + Length("cc.definition") + ")" : "") + ColumnsFrom(r, definitions, only) + ")" + Pair("co"));
            columns.Add("co.n");
            if (bytes) columns.Add("co.b");
            parts.Add("(SELECT COUNT_BIG(*)" + IndexesFrom(only) + ") AS ix (n)");
            parts.Add("(SELECT COUNT_BIG(*)" + ParametersFrom(only) + ") AS pa (n)");
            parts.Add("(SELECT COUNT_BIG(*)" + IndexColumnsFrom(only) + ") AS ic (n)");
            parts.Add("(SELECT COUNT_BIG(*)" + ForeignKeyColumnsFrom(only) + ") AS fk (n)");
            columns.AddRange(["ix.n", "pa.n", "ic.n", "fk.n"]);
        }
        if (definitions)
        {
            var length = bytes ? new[] { Length("m.definition"), Length("cc.definition"), Length("dc.definition") } : ["CONVERT(bigint, NULL)", "CONVERT(bigint, NULL)", "CONVERT(bigint, NULL)"];
            parts.Add("(SELECT COUNT_BIG(*)" + (bytes ? ", SUM(u.b)" : "") + " FROM (" + DefinitionsUnion(only, length[0], length[1], length[2]) + ") AS u (b))" + Pair("de"));
            columns.Add("de.n");
            if (bytes) columns.Add("de.b");
        }
        return "SELECT " + string.Join(", ", columns) + " FROM " + string.Join(" CROSS JOIN ", parts) + ";\n";
    }

    /// <summary>
    /// What a selective re-read adds to the ids it names (@ids, K10): the tables whose foreign keys reference one of them (the batch
    /// reads a key's columns by its parent, so a key whose referenced table was hidden when it was read names it only once its own
    /// table is read again), and from band 13 the history tables of the named current tables (the batch shows a history table
    /// below its current table through history_table_id, so a history table follows its table's visibility).
    /// </summary>
    public static string Related(SqlRender r) =>
        "SELECT fk.parent_object_id FROM sys.foreign_keys AS fk WHERE fk.referenced_object_id IN " + Only
        + (r.Band >= 13 ? " UNION SELECT t.history_table_id FROM sys.tables AS t WHERE t.history_table_id IS NOT NULL AND t.object_id IN " + Only : "") + ";\n";

    /// <summary>As NamedObjects, with a sixth column: a schema's owner (NULL on every other row, K8).</summary>
    internal static string OwnedNamedObjects(SqlRender r) =>
        "SELECT 'US', CONVERT(sysname, NULL), dp.name, dp.modify_date, CONVERT(bit, CASE WHEN dp.principal_id BETWEEN 2 AND 4 THEN 1 ELSE 0 END), CONVERT(int, NULL) FROM sys.database_principals AS dp"
        + " WHERE dp.type IN ('S', 'U', 'G', 'E', 'X', 'C', 'K')"
        + " UNION ALL SELECT 'RL', NULL, dp.name, dp.modify_date, CONVERT(bit, CASE WHEN dp.is_fixed_role = 1 OR dp.principal_id = 0 THEN 1 ELSE 0 END), NULL FROM sys.database_principals AS dp WHERE dp.type = 'R'"
        + " UNION ALL SELECT 'AR', NULL, dp.name, dp.modify_date, CONVERT(bit, 0), NULL FROM sys.database_principals AS dp WHERE dp.type = 'A'"
        + " UNION ALL SELECT 'SC', NULL, sc.name, NULL, CONVERT(bit, CASE WHEN sc.schema_id BETWEEN 2 AND 4 OR sc.schema_id >= 16384 THEN 1 ELSE 0 END), sc.principal_id FROM sys.schemas AS sc"
        + " UNION ALL SELECT 'AS', NULL, a.name, a.modify_date, CONVERT(bit, CASE WHEN a.is_user_defined = 1 THEN 0 ELSE 1 END), NULL FROM sys.assemblies AS a"
        + " UNION ALL SELECT 'AK', NULL, k.name, NULL, CONVERT(bit, 0), NULL FROM sys.asymmetric_keys AS k"
        + " UNION ALL SELECT 'CE', NULL, c.name, NULL, CONVERT(bit, 0), NULL FROM sys.certificates AS c"
        + " UNION ALL SELECT 'SK', NULL, k.name, k.modify_date, CONVERT(bit, CASE WHEN k.symmetric_key_id = 101 THEN 1 ELSE 0 END), NULL FROM sys.symmetric_keys AS k"
        + (r.Band >= 13
            ? " UNION ALL SELECT 'CM', NULL, k.name, k.modify_date, CONVERT(bit, 0), NULL FROM sys.column_master_keys AS k"
                + " UNION ALL SELECT 'CK', NULL, k.name, k.modify_date, CONVERT(bit, 0), NULL FROM sys.column_encryption_keys AS k"
                + " UNION ALL SELECT 'DS', NULL, e.name, NULL, CONVERT(bit, 0), NULL FROM sys.external_data_sources AS e"
                + " UNION ALL SELECT 'FF', NULL, f.name, NULL, CONVERT(bit, 0), NULL FROM sys.external_file_formats AS f"
            : "")
        + " UNION ALL SELECT 'DA', NULL, a.name, a.modify_date, CONVERT(bit, 0), NULL FROM sys.database_audit_specifications AS a"
        + " UNION ALL SELECT 'FC', NULL, c.name, NULL, CONVERT(bit, 0), NULL FROM sys.fulltext_catalogs AS c"
        + " UNION ALL SELECT 'FL', NULL, sl.name, sl.modify_date, CONVERT(bit, 0), NULL FROM sys.fulltext_stoplists AS sl"
        + " UNION ALL SELECT 'PS', NULL, ps.name, NULL, CONVERT(bit, 0), NULL FROM sys.partition_schemes AS ps"
        + " UNION ALL SELECT 'PF', NULL, pf.name, pf.modify_date, CONVERT(bit, 0), NULL FROM sys.partition_functions AS pf"
        + " UNION ALL SELECT 'PL', NULL, sp.name, sp.modify_date, CONVERT(bit, 0), NULL FROM sys.registered_search_property_lists AS sp"
        + " UNION ALL SELECT 'XS', xs.name, x.name, x.modify_date, CONVERT(bit, 0), NULL FROM sys.xml_schema_collections AS x JOIN sys.schemas AS xs ON xs.schema_id = x.schema_id"
        + " WHERE x.xml_collection_id > 1";

    /// <summary>
    /// Each indexed sys.objects row's own 8-byte hash (K7), the same in the fingerprint (summed as two 32-bit halves), the listing
    /// and the last column of <see cref="Batch"/>'s first result set: over its id, parent, date, name, schema, type, owner (its own,
    /// or its schema's: ALTER AUTHORIZATION, K8), whether the database tools support property hides it (K9), and its statistics'
    /// summed hashes (CREATE STATISTICS leaves the table's date as it was), so a rename, a schema transfer, a type change, a new
    /// owner, a property or a statistic created, renamed or dropped changes it even where the date stays. Over
    /// <see cref="ObjectHashJoins"/>, with sys.schemas as s.
    /// </summary>
    internal const string ObjectHash = "CONVERT(bigint, SUBSTRING(oh.v, 1, 8))";

    /// <summary>What <see cref="ObjectHash"/> reads beside sys.objects (o) and sys.schemas (s): the property, the statistics'
    /// hashes (sk) and the row's SHA-256 (oh), computed once per row through CROSS APPLY.</summary>
    internal static readonly string ObjectHashJoins = " LEFT JOIN sys.extended_properties AS ep ON ep.class = 1 AND ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.name = N'microsoft_database_tools_support'"
        + " LEFT JOIN (SELECT sx.object_id, SUM(" + High("sh") + "), SUM(" + Low("sh") + ") FROM sys.stats AS sx CROSS APPLY (SELECT " + Sha("sx.stats_id", "sx.name") + ") AS sh (v)"
        + " WHERE sx.auto_created = 0 GROUP BY sx.object_id) AS sk (object_id, h, l) ON sk.object_id = o.object_id"
        + " CROSS APPLY (SELECT " + Sha("o.object_id", "o.parent_object_id", "CONVERT(nvarchar(30), o.modify_date, 121)", "o.name", "o.schema_id", "o.type",
            "COALESCE(o.principal_id, s.principal_id)", "CASE WHEN ep.major_id IS NULL THEN 0 ELSE 1 END", "sk.h", "sk.l") + ") AS oh (v)";

    /// <summary>
    /// What tells whether a saved database still stands for the one the login sees now (<see cref="SqlSync"/>), one row: the
    /// database's identity (its id, when it was created or restored, its Service Broker GUID, a checksum of its collation, which
    /// decides how names compare, and its containment, which fixes a contained database's catalog collation, K12), its
    /// compatibility level (a selective re-read needs 130 for OPENJSON), then counts, latest dates and summed hashes of everything
    /// a database's batch reads: the indexed sys.objects rows (<see cref="ObjectHash"/>, which folds in their statistics), the other
    /// named objects (with a schema's owner), the user-defined types, the database DDL triggers and the plan guides; and last the
    /// login's permissions in the database (K8): its user token (user, public, groups and every nested role), the permissions
    /// granted to those principals, its effective database permissions, and with <paramref name="serverScope"/> its server ones.
    /// Only what the login may see is counted. No row where sys.databases does not show the database to the login. Each row is
    /// hashed on its own (SHA-256) and its first 8 bytes summed as two 32-bit halves in bigint (exact below 2^31 rows): an exclusive
    /// or (BINARY_CHECKSUM, CHECKSUM_AGG) would let two rows trading a value (two types swapping names) cancel out.
    /// </summary>
    public static string Fingerprint(SqlRender r, bool serverScope) =>
        "SELECT d.database_id, d.create_date, d.service_broker_guid, CHECKSUM(d.collation_name), d.compatibility_level, d.containment,"
        + " ob.n, ob.m, ob.h, ob.l, nm.n, nm.h, nm.l, ty.n, ty.h, ty.l, tr.n, tr.m, tr.h, tr.l, pg.n, pg.m, pg.h, pg.l, pm.n, pm.h, pm.l FROM sys.databases AS d"
        + " CROSS JOIN (SELECT COUNT_BIG(*), MAX(o.modify_date), SUM(" + High("oh") + "), SUM(" + Low("oh") + ")"
        + " FROM sys.objects AS o JOIN sys.schemas AS s ON s.schema_id = o.schema_id" + ObjectHashJoins + " WHERE o.type IN (" + ObjectTypes + ")) AS ob (n, m, h, l)"
        + " CROSS JOIN (SELECT COUNT_BIG(*), " + Sums("h") + " FROM (" + OwnedNamedObjects(r) + ") AS u (k, s, n, d, f, o)"
        + " CROSS APPLY (SELECT " + Sha("u.k", "u.s", "u.n", Date("u.d"), "u.f", "u.o") + ") AS h (v)) AS nm (n, h, l)"
        // A type dropped and created again keeps its user_type_id: a table type's object id, and an alias type's base type and
        // size, tell the new one apart (no table type is in sys.objects' aggregate).
        + " CROSS JOIN (SELECT COUNT_BIG(*), " + Sums("h") + " FROM sys.types AS t LEFT JOIN sys.table_types AS tt ON tt.user_type_id = t.user_type_id"
        + " CROSS APPLY (SELECT " + Sha("t.user_type_id", "t.name", "t.schema_id", "t.is_table_type", "t.is_assembly_type", "tt.type_table_object_id",
            "t.system_type_id", "t.max_length", "t.precision", "t.scale") + ") AS h (v) WHERE t.is_user_defined = 1) AS ty (n, h, l)"
        + " CROSS JOIN (SELECT COUNT_BIG(*), MAX(tr.modify_date), " + Sums("h") + " FROM sys.triggers AS tr"
        + " CROSS APPLY (SELECT " + Sha("tr.object_id", "tr.name", Date("tr.modify_date"), "tr.is_ms_shipped") + ") AS h (v) WHERE tr.parent_class = 0) AS tr (n, m, h, l)"
        + " CROSS JOIN (SELECT COUNT_BIG(*), MAX(g.modify_date), " + Sums("h") + " FROM sys.plan_guides AS g"
        + " CROSS APPLY (SELECT " + Sha("g.plan_guide_id", "g.name", Date("g.modify_date")) + ") AS h (v)) AS pg (n, m, h, l)"
        + " CROSS JOIN (SELECT COUNT_BIG(*), " + Sums("h") + " FROM (" + Permissions(serverScope) + ") AS u (k, a, b, c)"
        + " CROSS APPLY (SELECT " + Sha("u.k", "u.a", "u.b", "u.c") + ") AS h (v)) AS pm (n, h, l)"
        + " WHERE d.database_id = DB_ID();\n";

    /// <summary>The login's permissions in the database as rows of four texts (K8): its user token's principals (sys.user_token,
    /// readable with public alone, so a low-privilege login's nested roles are seen), the sys.database_permissions rows granted or
    /// denied to them, its effective database permissions, and with <paramref name="serverScope"/> its effective server ones
    /// (not on Azure SQL Database, nor for a contained user). No INSERT: a constant UNION ALL.</summary>
    internal static string Permissions(bool serverScope) =>
        "SELECT 'T', CONVERT(nvarchar(256), ut.principal_id), CONVERT(nvarchar(256), ut.sid, 1), CONVERT(nvarchar(256), ut.usage) FROM sys.user_token AS ut"
        + " UNION ALL SELECT 'P', CONCAT(dp.class, N'|', dp.major_id, N'|', dp.minor_id), CONVERT(nvarchar(256), dp.grantee_principal_id), CONCAT(dp.type, N'|', dp.state)"
        + " FROM sys.database_permissions AS dp WHERE dp.grantee_principal_id IN (SELECT ut.principal_id FROM sys.user_token AS ut)"
        + " UNION ALL SELECT 'D', CONVERT(nvarchar(256), p.entity_name), CONVERT(nvarchar(256), p.subentity_name), CONVERT(nvarchar(256), p.permission_name) FROM sys.fn_my_permissions(NULL, N'DATABASE') AS p"
        + (serverScope ? " UNION ALL SELECT 'S', CONVERT(nvarchar(256), p.entity_name), CONVERT(nvarchar(256), p.subentity_name), CONVERT(nvarchar(256), p.permission_name) FROM sys.fn_my_permissions(NULL, N'SERVER') AS p" : "");

    /// <summary>SHA-256 over <paramref name="fields"/> joined by bars (text through CONCAT, so NULL is empty).</summary>
    private static string Sha(params string[] fields) => "HASHBYTES('SHA2_256', CONCAT(" + string.Join(", N'|', ", fields) + "))";

    /// <summary>The high and low 32 bits of the first 8 bytes of <paramref name="alias"/>.v, each a non-negative bigint.</summary>
    private static string High(string alias) => "CONVERT(bigint, SUBSTRING(" + alias + ".v, 1, 4))";
    private static string Low(string alias) => "CONVERT(bigint, SUBSTRING(" + alias + ".v, 5, 4))";
    private static string Sums(string alias) => "SUM(" + High(alias) + "), SUM(" + Low(alias) + ")";

    /// <summary>The listing with each row's <see cref="ObjectHash"/>.</summary>
    public static readonly string HashedListing = "SELECT o.object_id, o.parent_object_id, o.modify_date, " + ObjectHash + " FROM sys.objects AS o JOIN sys.schemas AS s ON s.schema_id = o.schema_id"
        + ObjectHashJoins + " WHERE o.type IN (" + ObjectTypes + ") ORDER BY o.object_id;\n";

    /// <summary>The resource fingerprint with summed row hashes (K6).</summary>
    public const string HashedResourceFingerprint = "SELECT COUNT_BIG(*), MAX(o.modify_date), SUM(CONVERT(bigint, SUBSTRING(h.v, 1, 4))), SUM(CONVERT(bigint, SUBSTRING(h.v, 5, 4)))"
        + " FROM sys.all_objects AS o CROSS APPLY (SELECT HASHBYTES('SHA2_256', CONCAT(o.object_id, N'|', o.name, N'|', o.type, N'|', o.schema_id, N'|', CONVERT(nvarchar(30), o.modify_date, 121)))) AS h (v)"
        + " WHERE o.object_id < 0;";

    /// <summary>A date as text in a form that no session language or date format changes (style 121).</summary>
    private static string Date(string column) => "CONVERT(nvarchar(30), " + column + ", 121)";

    /// <summary>The literals <see cref="RowHash"/> adds.</summary>
    private static readonly IReadOnlySet<string> FingerprintLiterals = new HashSet<string>(StringComparer.Ordinal) { "'SHA2_256'", "N'|'", "N'DATABASE'", "N'SERVER'" };

    /// <summary>The indexed sys.objects rows as a selective re-read compares them with a saved database's (<see cref="SqlListing"/>):
    /// id, parent, date and <see cref="RowChecksum"/>, in id order.</summary>
    public const string Listing = "SELECT o.object_id, o.parent_object_id, o.modify_date, " + RowChecksum + " FROM sys.objects AS o" + StatsChecksums
        + " WHERE o.type IN (" + ObjectTypes + ") ORDER BY o.object_id;\n";

    /// <summary>Whether the database's catalog collation, which its object names compare under, tells case apart: a and A compared
    /// under CATALOG_DEFAULT (the database's collation, or a contained database's fixed catalog collation). No catalog row, so no
    /// metadata visibility can hide it.</summary>
    internal const string CaseSensitive = "SELECT CONVERT(bit, CASE WHEN NCHAR(97) COLLATE CATALOG_DEFAULT = NCHAR(65) THEN 0 ELSE 1 END), "
        + "CONVERT(bit, CASE WHEN NCHAR(105) COLLATE CATALOG_DEFAULT = NCHAR(73) THEN 0 ELSE 1 END);\n";

    /// <summary>The types columns and parameters name, by user_type_id: system ones, and with <paramref name="userDefined"/> the
    /// database's own (alias, CLR and table types) with their schema.</summary>
    internal static string Types(bool userDefined) =>
        "SELECT t.user_type_id, s.name, t.name, t.system_type_id, t.is_user_defined, t.is_table_type FROM sys.types AS t JOIN sys.schemas AS s ON s.schema_id = t.schema_id"
        + (userDefined ? "" : " WHERE t.is_user_defined = 0") + " ORDER BY t.user_type_id;\n";

    /// <summary>A column's type and flags after its object id and name: column_id, user_type_id, max_length, precision, scale,
    /// nullable, identity, computed, whether it has a default, and a vector's dimensions (where <paramref name="vector"/> says the
    /// server has the column; null otherwise).</summary>
    internal static string TypedColumns(bool vector) => "c.column_id, c.user_type_id, c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity, c.is_computed,"
        + " CONVERT(bit, CASE WHEN c.default_object_id <> 0 THEN 1 ELSE 0 END), " + (vector ? "c.vector_dimensions" : "CONVERT(int, NULL)");

    /// <summary>A parameter's direction, ordinal, type, READONLY and a vector's dimensions (where <paramref name="vector"/> says the
    /// server has the column; null otherwise) after its object id and name.</summary>
    internal static string TypedParameters(bool vector) => "p.is_output, p.parameter_id, p.user_type_id, p.max_length, p.precision, p.scale, p.is_readonly, "
        + (vector ? "p.vector_dimensions" : "CONVERT(int, NULL)");

    /// <summary>What identifies the resource database's objects as the login sees them (negative ids, in every database): how many,
    /// the latest change, and a checksum of their ids, names, types, schemas and dates. With the server's version and edition it
    /// keys the shared set (<see cref="ResourceCatalog"/>), so a server whose set differs never reuses another's, even where its
    /// version string is the same (Azure SQL Database keeps one across deployments).</summary>
    public const string ResourceFingerprint = "SELECT COUNT_BIG(*), MAX(o.modify_date), CHECKSUM_AGG(BINARY_CHECKSUM(o.object_id, o.name, o.type, o.schema_id, o.modify_date))"
        + " FROM sys.all_objects AS o WHERE o.object_id < 0;";

    /// <summary>The resource database's objects of the indexed types, the system types, their columns and parameters with their
    /// types (a scalar function's return as parameter 0), then (with <paramref name="definitions"/>) their definitions, each in id
    /// order. Every one is a system object.</summary>
    public static string ResourceObjects(bool definitions) =>
        "SELECT o.object_id, s.name, o.name, o.type, o.modify_date FROM sys.all_objects AS o JOIN sys.schemas AS s ON s.schema_id = o.schema_id"
        + " WHERE o.object_id < 0 AND o.type IN (" + ResourceTypes + ") ORDER BY o.object_id;\n"
        + Types(userDefined: false)
        + "SELECT c.object_id, c.name, " + TypedColumns(vector: false) + " FROM sys.all_columns AS c WHERE c.object_id < 0 ORDER BY c.object_id, c.column_id;\n"
        + "SELECT p.object_id, p.name, " + TypedParameters(vector: false) + " FROM sys.all_parameters AS p WHERE p.object_id < 0 ORDER BY p.object_id, p.parameter_id;\n"
        + (definitions ? "SELECT m.object_id, m.definition FROM sys.all_sql_modules AS m WHERE m.object_id < 0 AND m.definition IS NOT NULL ORDER BY m.object_id;\n" : "");

    /// <summary>Problems with every statement the index runs; empty when they pass. Each passes Object Explorer's own lint
    /// (<see cref="CatalogSql.Lint"/>): the database listing may call HAS_DBACCESS, the batches may not.</summary>
    public static List<string> Lint()
    {
        var problems = new List<string>();
        var texts = new List<string> { Databases, ResourceFingerprint, ModuleCall, ModuleCallIds, Listing, ResourceObjects(true), Server(true, true), Agent };
        for (var band = ExplorerCatalog.MinBand; band <= ExplorerCatalog.MaxBand; band++)
        {
            var render = new SqlRender(band);
            problems.AddRange(CatalogSql.Lint(Databases, render, list: false, mayCheckAccess: true).Select(problem => "databases " + problem));
            foreach (var definitions in new[] { false, true })
            {
                foreach (var children in new[] { false, true })
                {
                    foreach (var only in new[] { false, true })
                    {
                        texts.Add(Batch(render, definitions, children, only));
                        problems.AddRange(CatalogSql.Lint(Batch(render, definitions, children, only), render, list: false, mayCheckAccess: false, OnlyLiterals).Select(problem => "batch " + band + " " + problem));
                        var vector = render with { VectorDimensions = true };
                        texts.Add(Batch(vector, definitions, children, only));
                        problems.AddRange(CatalogSql.Lint(Batch(vector, definitions, children, only), vector, list: false, mayCheckAccess: false, OnlyLiterals).Select(problem => "vector batch " + band + " " + problem));
                    }
                }
                problems.AddRange(CatalogSql.Lint(ResourceObjects(definitions), render, list: false, mayCheckAccess: false).Select(problem => "resource " + problem));
                foreach (var box in new[] { false, true })
                    problems.AddRange(CatalogSql.Lint(Server(box, definitions), render, list: false, mayCheckAccess: false).Select(problem => "server " + problem));
            }
            problems.AddRange(CatalogSql.Lint(ResourceFingerprint, render, list: false, mayCheckAccess: false).Select(problem => "fingerprint " + problem));
            texts.Add(Committed + Fingerprint(render));
            problems.AddRange(CatalogSql.Lint(Fingerprint(render), render, list: false, mayCheckAccess: false, FingerprintLiterals).Select(problem => "database fingerprint " + band + " " + problem));
            problems.AddRange(CatalogSql.Lint(Listing, render, list: false, mayCheckAccess: false).Select(problem => "listing " + problem));
            foreach (var definitions in new[] { false, true })
                foreach (var children in new[] { false, true })
                    foreach (var only in new[] { false, true })
                        foreach (var lengths in new[] { false, true })
                        {
                            texts.Add(Verify(render, definitions, children, only, lengths));
                            problems.AddRange(CatalogSql.Lint(Verify(render, definitions, children, only, lengths), render, list: false, mayCheckAccess: false, OnlyLiterals).Select(problem => "verify " + band + " " + problem));
                        }
            foreach (var serverScope in new[] { false, true })
            {
                texts.Add(Committed + Fingerprint(render, serverScope));
                problems.AddRange(CatalogSql.Lint(Fingerprint(render, serverScope), render, list: false, mayCheckAccess: false, FingerprintLiterals).Select(problem => "hashed fingerprint " + band + " " + problem));
            }
            texts.Add(Related(render));
            problems.AddRange(CatalogSql.Lint(Related(render), render, list: false, mayCheckAccess: false, OnlyLiterals).Select(problem => "related " + band + " " + problem));
            texts.Add(HashedListing);
            problems.AddRange(CatalogSql.Lint(HashedListing, render, list: false, mayCheckAccess: false, FingerprintLiterals).Select(problem => "hashed listing " + problem));
            texts.Add(HashedResourceFingerprint);
            problems.AddRange(CatalogSql.Lint(HashedResourceFingerprint, render, list: false, mayCheckAccess: false, FingerprintLiterals).Select(problem => "hashed resource " + problem));
            problems.AddRange(CatalogSql.Lint(Agent, render, list: false, mayCheckAccess: false, AgentLiterals).Select(problem => "agent " + problem));
        }
        foreach (var text in texts)
        {
            if (text.Contains("OBJECT_DEFINITION", StringComparison.OrdinalIgnoreCase)) problems.Add("reads OBJECT_DEFINITION");
            foreach (var write in new[] { "INSERT ", "UPDATE ", "DELETE ", "MERGE ", "CREATE ", "ALTER ", "DROP ", "EXEC (", "EXECUTE (", "#" })
                if (text.Contains(write, StringComparison.OrdinalIgnoreCase)) problems.Add("contains " + write.Trim());
        }
        if (Batch(new SqlRender(ExplorerCatalog.MaxBand), true).Contains("@db", StringComparison.Ordinal)) problems.Add("the batch names @db");
        if (Batch(new SqlRender(ExplorerCatalog.MaxBand), true, only: true).Contains("@db", StringComparison.Ordinal)) problems.Add("the selective batch names @db");
        if (Batch(new SqlRender(ExplorerCatalog.MaxBand), true).Contains("@ids", StringComparison.Ordinal)) problems.Add("the whole batch names @ids");
        if (!Batch(new SqlRender(ExplorerCatalog.MaxBand), true).Contains("st.auto_created = 0", StringComparison.Ordinal)) problems.Add("the batch indexes auto-created statistics");
        return problems;
    }
}
