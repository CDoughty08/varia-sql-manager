using System.Globalization;
using System.Text.RegularExpressions;
using Varia.Backend.Explorer;

namespace Varia.Backend.Ssis;

/// <summary>Everything a statement's text depends on: the server's version band and the catalog's features. Two requests
/// with equal renders run the same text.</summary>
internal readonly record struct SsisRender(int Band, SsisFeatures Features);

/// <summary>Constant SQL for the SSIS Catalog (D-ssis 4.6), run in the catalog's database on the SSIS read pool: values are
/// always parameters, names are never part of the text, and every statement reads. The offline lint (SsisChecks) renders
/// every statement for bands 13 to 17 and every feature set and checks the rules in <see cref="Lint"/>.</summary>
internal static partial class SsisSql
{
    /// <summary>The profile's role checks read as the live reads do (owner decision 4): IS_MEMBER waits on an uncommitted change to
    /// a role's members even under READ UNCOMMITTED (docs/integration-services.md), so they get the short lock timeout.</summary>
    public const string ProfilePrologue = OwnSql.Marker + "SET NOCOUNT ON; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; SET LOCK_TIMEOUT 1000; SET DEADLOCK_PRIORITY LOW;\n";

    /// <summary>Describe reads (D-ssis 4.2): READ COMMITTED when SSISDB runs RCSI (it then reads committed rows without
    /// waiting), otherwise READ UNCOMMITTED, which the catalog's own writes and nightly cleanup cannot block for long.</summary>
    public static string ReadPrologue(bool rcsi) => OwnSql.Marker + "SET NOCOUNT ON; SET TRANSACTION ISOLATION LEVEL " + (rcsi ? "READ COMMITTED" : "READ UNCOMMITTED") + "; SET LOCK_TIMEOUT 5000; SET DEADLOCK_PRIORITY LOW;\n";

    /// <summary>The catalog's database state and user access, read on a connection outside it when opening it fails (4060): no
    /// row when it does not exist.</summary>
    public const string CatalogState = "SELECT d.state, d.user_access FROM sys.databases AS d WHERE d.name = @catalog;";

    /// <summary>The actions connection's session (D-ssis 4.2): READ COMMITTED, and writes wait for locks as SSMS does (no
    /// LOCK_TIMEOUT) until Stop. XACT_ABORT stays off, as in SSMS: the catalog's procedures manage their own transactions.</summary>
    public const string ActionPrologue = "SET NOCOUNT ON; SET TRANSACTION ISOLATION LEVEL READ COMMITTED; SET LOCK_TIMEOUT -1; SET DEADLOCK_PRIORITY NORMAL;";

    /// <summary>Stop Operation's preflight, and its second look after the catalog refuses: the operation's type and status, or no
    /// row when it does not exist or the login may not read it (the catalog view's row-level security). Each statement sets its
    /// own lock timeout, so neither depends on how long a SET inside a parameterized batch lasts.</summary>
    public static readonly string OperationPreflight = "SET LOCK_TIMEOUT " + SsisCatalog.Current.Limit("preflightLockTimeoutMs") + ";\n"
        + "SELECT o.operation_type, o.status FROM [catalog].[operations] AS o WHERE o.operation_id = @operation_id;";

    // Compare the returned names ordinally in the sidecar, independently of the catalog's collation.
    public static readonly string StopExecutionPreflight = "SET LOCK_TIMEOUT " + SsisCatalog.Current.Limit("preflightLockTimeoutMs") + ";\n"
        + "SELECT o.operation_type, o.status, e.folder_name, e.project_name, e.package_name FROM [catalog].[operations] AS o "
        + "JOIN [catalog].[executions] AS e ON e.execution_id = o.operation_id WHERE o.operation_id = @operation_id;";

    /// <summary>Execute Package preflight: verifies the package exists in the folder/project and, when @reference_id is given,
    /// that the environment reference belongs to the project.</summary>
    public static readonly string PackageExecutePreflight = "SET LOCK_TIMEOUT " + SsisCatalog.Current.Limit("preflightLockTimeoutMs") + ";\n"
        + "SELECT p.project_id, pk.package_id, CASE WHEN @reference_id IS NULL THEN CONVERT(bit, 1) "
        + "WHEN EXISTS (SELECT 1 FROM [catalog].[environment_references] AS r WHERE r.project_id = p.project_id AND r.reference_id = @reference_id) THEN CONVERT(bit, 1) ELSE CONVERT(bit, 0) END "
        + "FROM [catalog].[folders] AS f JOIN [catalog].[projects] AS p ON p.folder_id = f.folder_id "
        + "JOIN [catalog].[packages] AS pk ON pk.project_id = p.project_id "
        + "WHERE f.name = @folder_name AND p.name = @project_name AND pk.name = @package_name;";

    /// <summary>Configure Catalog's preflight: the catalog's properties as the catalog describe reads them (one character past the
    /// value bound), so the action compares the describe's revision with what it is about to change.</summary>
    public static readonly string CatalogPropertiesPreflight = "SET LOCK_TIMEOUT " + SsisCatalog.Current.Limit("preflightLockTimeoutMs") + ";\n"
        + "SELECT TOP (@take) cp.property_name, LEFT(cp.property_value, @chars + 1) FROM [catalog].[catalog_properties] AS cp ORDER BY cp.property_name;";

    private static (string Text, bool List)[] CustomizedLevels(SsisRender render) => render.Features.CustomizedLoggingLevels
        ? [("IF @admin = 1 SELECT TOP (@take) l.name FROM [catalog].[customized_logging_levels] AS l ORDER BY l.name;", true)]
        : [];
    /// <summary>Add and Remove Reference's preflight: the project's id (absent when it does not exist or the login may not read it),
    /// whether the environment exists in the folder the reference names, and whether the project holds the reference (by its id, or
    /// one of the same type to the same environment).</summary>
    public static readonly string ReferencePreflight = "SET LOCK_TIMEOUT " + SsisCatalog.Current.Limit("preflightLockTimeoutMs") + ";\n"
        + "SELECT p.project_id, CONVERT(bit, CASE WHEN EXISTS (SELECT 1 FROM [catalog].[environments] AS e JOIN [catalog].[folders] AS ef ON ef.folder_id = e.folder_id "
        + "WHERE ef.name = @environment_folder AND e.name = @environment_name) THEN 1 ELSE 0 END), "
        + "CONVERT(bit, CASE WHEN EXISTS (SELECT 1 FROM [catalog].[environment_references] AS r WHERE r.project_id = p.project_id AND (r.reference_id = @reference_id "
        + "OR (r.reference_type = @reference_type AND r.environment_name = @environment_name AND (@reference_type = 'R' OR r.environment_folder_name = @environment_folder)))) THEN 1 ELSE 0 END) "
        + "FROM [catalog].[projects] AS p JOIN [catalog].[folders] AS f ON f.folder_id = p.folder_id WHERE f.name = @folder AND p.name = @project;";

    /// <summary>The write templates by verb, one statement per step: values are parameters, and each calls only its verb's
    /// catalog procedures (<see cref="LintWrite"/>).</summary>
    public static IReadOnlyList<string> WriteTemplates(string verb) => verb switch
    {
        "stopOperation" => ["SET LOCK_TIMEOUT -1;\nEXEC [catalog].[stop_operation] @operation_id = @operation_id;"],
        "configureCatalog" => ["SET LOCK_TIMEOUT -1;\nEXEC [catalog].[configure_catalog] @property_name = @property_name, @property_value = @property_value;"],
        // A relative reference passes no folder: the catalog finds the environment in the project's own folder.
        "addReference" => ["SET LOCK_TIMEOUT -1;\nDECLARE @reference_id bigint;\nEXEC [catalog].[create_environment_reference] @folder_name = @folder_name, @project_name = @project_name, "
            + "@environment_name = @environment_name, @reference_type = @reference_type, @environment_folder_name = @environment_folder_name, @reference_id = @reference_id OUTPUT;"],
        "removeReference" => ["SET LOCK_TIMEOUT -1;\nEXEC [catalog].[delete_environment_reference] @reference_id = @reference_id;"],
        "executePackage" =>
        [
            "SET LOCK_TIMEOUT -1;\nEXEC [catalog].[create_execution] @folder_name = @folder_name, @project_name = @project_name, @package_name = @package_name, @reference_id = @reference_id, @use32bitruntime = @use32bitruntime, @execution_id = @execution_id OUTPUT;",
            "SET LOCK_TIMEOUT -1;\nEXEC [catalog].[create_execution] @folder_name = @folder_name, @project_name = @project_name, @package_name = @package_name, @reference_id = @reference_id, @use32bitruntime = @use32bitruntime, @runinscaleout = @runinscaleout, @useanyworker = @useanyworker, @execution_id = @execution_id OUTPUT;",
            "SET LOCK_TIMEOUT -1;\nEXEC [catalog].[set_execution_parameter_value] @execution_id = @execution_id, @object_type = @object_type, @parameter_name = @parameter_name, @parameter_value = @parameter_value;",
            "SET LOCK_TIMEOUT -1;\nEXEC [catalog].[set_execution_property_override_value] @execution_id = @execution_id, @property_path = @property_path, @property_value = @property_value, @sensitive = @sensitive;",
            "SET LOCK_TIMEOUT -1;\nEXEC @start_result = [catalog].[start_execution] @execution_id = @execution_id;",
            "SET LOCK_TIMEOUT -1;\nEXEC @start_result = [catalog].[start_execution] @execution_id = @execution_id, @retry_count = @retry_count;"
        ],
        "createFolder" => ["SET LOCK_TIMEOUT -1;\nDECLARE @folder_id bigint;\nEXEC [catalog].[create_folder] @folder_name = @folder_name, @folder_id = @folder_id OUTPUT;"],
        "createEnvironment" => ["SET LOCK_TIMEOUT -1;\nEXEC [catalog].[create_environment] @folder_name = @folder_name, @environment_name = @environment_name, @environment_description = @environment_description;"],
        "deleteEnvironment" => ["SET LOCK_TIMEOUT -1;\nEXEC [catalog].[delete_environment] @folder_name = @folder_name, @environment_name = @environment_name;"],
        "createEnvironmentVariable" => ["SET LOCK_TIMEOUT -1;\nEXEC [catalog].[create_environment_variable] @folder_name = @folder_name, @environment_name = @environment_name, @variable_name = @variable_name, @data_type = @data_type, @sensitive = @sensitive, @value = @value, @description = @description;"],
        "setEnvironmentVariableValue" => ["SET LOCK_TIMEOUT -1;\nEXEC [catalog].[set_environment_variable_value] @folder_name = @folder_name, @environment_name = @environment_name, @variable_name = @variable_name, @value = @value;"],
        "setEnvironmentVariableProperty" => ["SET LOCK_TIMEOUT -1;\nEXEC [catalog].[set_environment_variable_property] @folder_name = @folder_name, @environment_name = @environment_name, @variable_name = @variable_name, @property_name = @property_name, @property_value = @property_value;"],
        "setEnvironmentVariableProtection" => ["SET LOCK_TIMEOUT -1;\nEXEC [catalog].[set_environment_variable_protection] @folder_name = @folder_name, @environment_name = @environment_name, @variable_name = @variable_name, @sensitive = @sensitive;"],
        "deleteEnvironmentVariable" => ["SET LOCK_TIMEOUT -1;\nEXEC [catalog].[delete_environment_variable] @folder_name = @folder_name, @environment_name = @environment_name, @variable_name = @variable_name;"],
        "cloneEnvironment" =>
        [
            "SET LOCK_TIMEOUT -1;\nEXEC [catalog].[create_environment] @folder_name = @folder_name, @environment_name = @environment_name, @environment_description = @environment_description;",
            "SET LOCK_TIMEOUT -1;\nEXEC [catalog].[create_environment_variable] @folder_name = @folder_name, @environment_name = @environment_name, @variable_name = @variable_name, @data_type = @data_type, @sensitive = @sensitive, @value = @value, @description = @description;"
        ],
        "setObjectParameterValue" => ["SET LOCK_TIMEOUT -1;\nEXEC [catalog].[set_object_parameter_value] @object_type = @object_type, @folder_name = @folder_name, @project_name = @project_name, @parameter_name = @parameter_name, @parameter_value = @parameter_value, @object_name = @object_name, @value_type = @value_type;"],
        "clearObjectParameterValue" => ["SET LOCK_TIMEOUT -1;\nEXEC [catalog].[clear_object_parameter_value] @object_type = @object_type, @folder_name = @folder_name, @project_name = @project_name, @parameter_name = @parameter_name, @object_name = @object_name;"],
        _ => throw new InvalidOperationException("Unknown SSIS verb " + verb + ".")
    };

    private static string Has(string table) => "CONVERT(bit, CASE WHEN EXISTS (SELECT 1 FROM sys.objects AS o JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
        + "WHERE s.name = N'catalog' AND o.name = N'" + table + "') THEN 1 ELSE 0 END)";
    private static string HasColumn(string table, string column) => "CONVERT(bit, CASE WHEN EXISTS (SELECT 1 FROM sys.columns AS c JOIN sys.objects AS o ON o.object_id = c.object_id "
        + "JOIN sys.schemas AS s ON s.schema_id = o.schema_id WHERE s.name = N'catalog' AND o.name = N'" + table + "' AND c.name = N'" + column + "') THEN 1 ELSE 0 END)";

    /// <summary>SsisProfile in one batch, in the catalog's database: RCSI, the features (through sys.objects and sys.columns,
    /// never OBJECT_ID or COL_LENGTH, which ignore the lock timeout), and the caller's roles. A sysadmin's IS_MEMBER is never
    /// evaluated, so a pending change to the SSIS roles cannot block it.</summary>
    public static readonly string Profile = "SELECT d.is_read_committed_snapshot_on FROM sys.databases AS d WHERE d.name = @catalog;\n"
        + "SELECT " + Has("customized_logging_levels") + ", " + Has("worker_agents") + ", " + HasColumn("event_messages", "event_message_guid") + ", "
        + HasColumn("executions", "executed_count") + ", " + Has("get_operation_log_size") + ", " + Has("check_schema_version") + ";\n"
        + "SELECT CONVERT(bit, ISNULL(IS_SRVROLEMEMBER(N'sysadmin'), 0)), CONVERT(bit, CASE WHEN IS_SRVROLEMEMBER(N'sysadmin') = 1 THEN 0 ELSE ISNULL(IS_MEMBER(N'ssis_admin'), 0) END), "
        + "CONVERT(bit, CASE WHEN IS_SRVROLEMEMBER(N'sysadmin') = 1 THEN 0 ELSE ISNULL(IS_MEMBER(N'ssis_logreader'), 0) END);";

    /// <summary>What one view reads, as one batch of its statements.</summary>
    public static string Describe(string view, SsisRender render) => string.Join("\n", Statements(view, render).Select(statement => statement.Text));

    /// <summary>One view's statements in order, each marked when it lists rows: the lint holds every such statement to TOP
    /// (@take) and ORDER BY on its own, so one bounded list cannot cover an unbounded one in the same batch. The others read
    /// at most one row: a count, a lookup into a variable, or an object by its key.</summary>
    public static (string Text, bool List)[] Statements(string view, SsisRender render) => view switch
    {
        "catalog" =>
        [
            ("SELECT COUNT_BIG(*) FROM [catalog].[folders] AS f;", false),
            // One character past the bound, so the reader can tell a cut value from one exactly 4,000 characters long.
            ("IF @admin = 1 SELECT TOP (@take) cp.property_name, LEFT(cp.property_value, @chars + 1) FROM [catalog].[catalog_properties] AS cp ORDER BY cp.property_name;", true),
            // The server-wide logging level's choices, on a catalog that has customized logging levels.
            .. CustomizedLevels(render)
        ],
        "folder" =>
        [
            ("SELECT f.folder_id, f.name, f.description, f.created_by_name, f.created_time, "
                + "(SELECT COUNT_BIG(*) FROM [catalog].[projects] AS p WHERE p.folder_id = f.folder_id), (SELECT COUNT_BIG(*) FROM [catalog].[environments] AS e WHERE e.folder_id = f.folder_id) "
                + "FROM [catalog].[folders] AS f WHERE f.name = @folder;", false)
        ],
        "project" =>
        [
            (ProjectLookup, false),
            ("SELECT p.project_id, f.name, p.name, p.description, p.project_format_version, p.deployed_by_name, p.last_deployed_time, p.created_time, p.object_version_lsn, "
                + "p.validation_status, p.last_validation_time FROM [catalog].[projects] AS p JOIN [catalog].[folders] AS f ON f.folder_id = p.folder_id WHERE p.project_id = @project_id;", false),
            ("SELECT TOP (@take) pk.name, pk.entry_point, pk.description, pk.version_major, pk.version_minor, pk.version_build FROM [catalog].[packages] AS pk "
                + "WHERE pk.project_id = @project_id ORDER BY pk.name;", true),
            (Parameters("20", "@project"), true),
            ("SELECT TOP (@take) r.reference_id, r.reference_type, r.environment_folder_name, r.environment_name, r.validation_status FROM [catalog].[environment_references] AS r "
                + "WHERE r.project_id = @project_id ORDER BY r.reference_id;", true),
            // What Add reference offers: every environment the login may read (the catalog's views filter by permission).
            ("SELECT TOP (@take) f.name, e.name, (SELECT COUNT_BIG(*) FROM [catalog].[environment_variables] AS v WHERE v.environment_id = e.environment_id) "
                + "FROM [catalog].[environments] AS e JOIN [catalog].[folders] AS f ON f.folder_id = e.folder_id ORDER BY f.name, e.name;", true),
            // The project's and its packages' parameters bound to an environment variable, and which environments hold a variable of
            // those names: what each reference supplies, and what removing one leaves unsupplied. The referenced environments come
            // first, so a cut list (the project's answer is then truncated) still has what the summary and Remove need.
            ("SELECT TOP (@take) op.object_type, op.object_name, op.parameter_name, op.referenced_variable_name FROM [catalog].[object_parameters] AS op "
                + "WHERE op.project_id = @project_id AND op.value_type = 'R' AND op.referenced_variable_name IS NOT NULL ORDER BY op.object_type, op.object_name, op.parameter_name;", true),
            ("SELECT TOP (@take) f.name, e.name, v.name FROM [catalog].[environment_variables] AS v JOIN [catalog].[environments] AS e ON e.environment_id = v.environment_id "
                + "JOIN [catalog].[folders] AS f ON f.folder_id = e.folder_id WHERE v.name IN (SELECT op.referenced_variable_name FROM [catalog].[object_parameters] AS op "
                + "WHERE op.project_id = @project_id AND op.value_type = 'R') ORDER BY CASE WHEN EXISTS (SELECT 1 FROM [catalog].[environment_references] AS r "
                + "WHERE r.project_id = @project_id AND r.environment_name = e.name AND ((r.reference_type = 'R' AND f.folder_id = (SELECT p.folder_id FROM [catalog].[projects] AS p "
                + "WHERE p.project_id = @project_id)) OR (r.reference_type = 'A' AND r.environment_folder_name = f.name))) THEN 0 ELSE 1 END, f.name, e.name, v.name;", true)
        ],
        "package" =>
        [
            (ProjectLookup, false),
            ("SELECT pk.package_id, pk.name, pk.description, pk.package_format_version, pk.version_major, pk.version_minor, pk.version_build, pk.version_comments, pk.entry_point, "
                + "pk.validation_status, pk.last_validation_time FROM [catalog].[packages] AS pk WHERE pk.project_id = @project_id AND pk.name = @name;", false),
            (Parameters("30", "@name"), true)
        ],
        "packageExecute" =>
        [
            (ProjectLookup, false),
            ("SELECT pk.package_id, pk.name, pk.description, pk.entry_point FROM [catalog].[packages] AS pk WHERE pk.project_id = @project_id AND pk.name = @name;", false),
            (Parameters("20", "@project"), true),
            (Parameters("30", "@name"), true),
            ("SELECT TOP (@take) r.reference_id, r.reference_type, r.environment_folder_name, r.environment_name, r.validation_status FROM [catalog].[environment_references] AS r "
                + "WHERE r.project_id = @project_id ORDER BY r.reference_id;", true),
            // A plain variable that a sensitive parameter of the project uses is withheld too. The server decides, over every
            // parameter, so a cut parameter list cannot uncover a value; UPPER because the dialog matches names without case.
            ("SELECT TOP (@take) ef.name, e.name, v.name, v.type, v.sensitive, CASE WHEN v.sensitive = 1 OR used.masked = 1 THEN NULL ELSE v.value END, used.masked "
                + "FROM [catalog].[environment_variables] AS v "
                + "CROSS APPLY (SELECT CONVERT(bit, CASE WHEN EXISTS (SELECT 1 FROM [catalog].[object_parameters] AS op WHERE op.project_id = @project_id AND op.sensitive = 1 "
                + "AND op.value_type = 'R' AND UPPER(op.referenced_variable_name) = UPPER(v.name)) THEN 1 ELSE 0 END) AS masked) AS used "
                + "JOIN [catalog].[environments] AS e ON e.environment_id = v.environment_id "
                + "JOIN [catalog].[folders] AS ef ON ef.folder_id = e.folder_id "
                + "WHERE EXISTS (SELECT 1 FROM [catalog].[environment_references] AS r WHERE r.project_id = @project_id AND r.environment_name = e.name "
                + "AND ((r.reference_type = 'R' AND ef.name = @folder) OR (r.reference_type = 'A' AND r.environment_folder_name = ef.name))) "
                + "ORDER BY ef.name, e.name, v.name;", true),
            render.Features.CustomizedLoggingLevels
                ? ("SELECT TOP (@take) cl.name, cl.description FROM [catalog].[customized_logging_levels] AS cl ORDER BY cl.name;", true)
                : ("SELECT TOP (@take) CONVERT(nvarchar(128), NULL), CONVERT(nvarchar(1024), NULL) WHERE 1 = 0 ORDER BY 1;", true),
            ("IF @admin = 1 SELECT TOP (@take) cp.property_name, LEFT(cp.property_value, @chars + 1) FROM [catalog].[catalog_properties] AS cp WHERE cp.property_name = @server_logging_level ORDER BY cp.property_name "
                + "ELSE SELECT TOP (@take) CONVERT(nvarchar(128), NULL), CONVERT(nvarchar(4000), NULL) WHERE 1 = 0 ORDER BY 1;", true),
            render.Features.ScaleOut
                ? ("IF @admin = 1 SELECT COUNT_BIG(*) FROM [catalog].[worker_agents] AS w WHERE w.[IsEnabled] = 1 ELSE SELECT CONVERT(bigint, -1);", false)
                : ("SELECT CONVERT(bigint, 0);", false)
        ],
        "environment" =>
        [
            ("DECLARE @environment_id bigint;\n"
                + "SELECT @environment_id = e.environment_id FROM [catalog].[environments] AS e JOIN [catalog].[folders] AS f ON f.folder_id = e.folder_id WHERE f.name = @folder AND e.name = @name;", false),
            ("SELECT e.environment_id, f.name, e.name, e.description, e.created_by_name, e.created_time FROM [catalog].[environments] AS e "
                + "JOIN [catalog].[folders] AS f ON f.folder_id = e.folder_id WHERE e.environment_id = @environment_id;", false),
            // The catalog returns no value for a sensitive variable either; the CASE keeps one from ever reaching the answer.
            ("SELECT TOP (@take) v.name, v.type, v.description, v.sensitive, CASE WHEN v.sensitive = 1 THEN NULL ELSE v.value END FROM [catalog].[environment_variables] AS v "
                + "WHERE v.environment_id = @environment_id ORDER BY v.name;", true)
        ],
        // Every package the login may read (the catalog views' row-level security), for the Agent SSIS step's picker.
        "packages" =>
        [
            ("SELECT TOP (@take) f.name, p.name, pk.name, pk.entry_point FROM [catalog].[packages] AS pk JOIN [catalog].[projects] AS p ON p.project_id = pk.project_id "
                + "JOIN [catalog].[folders] AS f ON f.folder_id = p.folder_id ORDER BY f.name, p.name, pk.name;", true)
        ],
        _ => throw new InvalidOperationException("Unknown SSIS view " + view + ".")
    };

    /// <summary>The bit parameter that keeps one message type in the run page's type filter: @t10 for type 10, @tunknown for -1
    /// (Unknown), which also keeps every type the catalogue does not name.</summary>
    public static string TypeParameter(int code) => code < 0 ? "@tunknown" : "@t" + code.ToString(CultureInfo.InvariantCulture);

    public const string ExecutionOverview =
        "SELECT e.execution_id, e.folder_name, e.project_name, e.package_name, e.environment_folder_name, e.environment_name, e.executed_as_name, e.caller_name, e.use32bitruntime, "
        + "e.status, e.created_time, e.start_time, e.end_time, e.stopped_by_name, e.server_name, e.machine_name, SYSDATETIMEOFFSET() FROM [catalog].[executions] AS e "
        + "WHERE e.execution_id = @execution_id;";

    /// <summary>The run page (ssis.execution), one batch: the package the execution ran, looked up into variables; the execution's row
    /// (none when the catalog no longer has it or the login may not read it: the catalog views' row-level security); every message
    /// counted by type; the newest messages of the types whose bit parameter is 1 (and of @source's task, when it is not NULL), newest
    /// first; the executables with their statistics summed, in the order they started; the parameter values it used, a sensitive one
    /// never read; this run and the package's runs before it (@runs), each with its caller and error and warning counts (one pass
    /// over its catalog.operation_messages), and the package's next run; and the task durations of the
    /// package's last @runs succeeded runs before this one, for the usual durations. Long texts are read one character past the bound,
    /// so a cut one can be told from one exactly that long. The type filter comes from the catalogue, so the text is the same for
    /// every request. Each listing is TOP (@take); the runs read TOP (@runs) inside it.</summary>
    public static (string Text, bool List)[] Execution(SsisCatalog catalog)
    {
        var named = catalog.MessageTypes.Keys.Where(code => code >= 0).Order().ToList();
        var filter = string.Join(" OR ", catalog.MessageTypes.Keys.Order().Select(code => "(" + TypeParameter(code) + " = 1 AND m.message_type "
            + (code < 0 ? "NOT IN (" + string.Join(", ", named) + ")" : "= " + code.ToString(CultureInfo.InvariantCulture)) + ")"));
        const string SamePackage = "e.folder_name = @folder AND e.project_name = @project AND e.package_name = @package";
        return
        [
            ("DECLARE @folder sysname, @project sysname, @package nvarchar(260);\n"
                + "SELECT @folder = e.folder_name, @project = e.project_name, @package = e.package_name FROM [catalog].[executions] AS e WHERE e.execution_id = @execution_id;", false),
            (ExecutionOverview, false),
            ("SELECT TOP (@take) m.message_type, COUNT_BIG(*) FROM [catalog].[event_messages] AS m WHERE m.operation_id = @execution_id GROUP BY m.message_type ORDER BY m.message_type;", true),
            ("SELECT TOP (@take) m.event_message_id, m.message_time, m.message_type, m.message_source_type, m.message_source_name, m.package_name, m.event_name, "
                + "LEFT(m.execution_path, @chars + 1), m.message_code, LEFT(m.message, @chars + 1) FROM [catalog].[event_messages] AS m "
                + "WHERE m.operation_id = @execution_id AND (@source IS NULL OR m.message_source_name = @source) AND (" + filter + ") ORDER BY m.message_time DESC, m.event_message_id DESC;", true),
            ("SELECT TOP (@take) LEFT(x.package_path, @chars + 1), LEFT(x.executable_name, @chars + 1), st.started, st.ended, st.duration, st.runs, st.failed, LEFT(x.executable_guid, 38) FROM [catalog].[executables] AS x "
                + "OUTER APPLY (SELECT MIN(s.start_time) AS started, MAX(s.end_time) AS ended, SUM(CAST(s.execution_duration AS bigint)) AS duration, COUNT_BIG(s.statistics_id) AS runs, "
                + "MAX(CASE WHEN s.execution_result = 1 THEN 1 ELSE 0 END) AS failed FROM [catalog].[executable_statistics] AS s WHERE s.execution_id = x.execution_id AND s.executable_id = x.executable_id) AS st "
                + "WHERE x.execution_id = @execution_id ORDER BY CASE WHEN st.started IS NULL THEN 1 ELSE 0 END, st.started, x.executable_id;", true),
            ("SELECT TOP (@take) p.object_type, p.parameter_name, p.parameter_data_type, CASE WHEN p.sensitive = 1 THEN NULL ELSE LEFT(CONVERT(nvarchar(4000), p.parameter_value), @chars + 1) END, "
                + "p.sensitive, p.required, p.value_set, p.runtime_override FROM [catalog].[execution_parameter_values] AS p WHERE p.execution_id = @execution_id ORDER BY p.object_type, p.parameter_name;", true),
            ("SELECT TOP (@take) r.execution_id, r.status, r.start_time, r.end_time, r.caller_name, c.errors, c.warnings "
                + "FROM (SELECT TOP (@runs) e.execution_id, e.status, e.start_time, e.end_time, e.caller_name FROM [catalog].[executions] AS e "
                + "WHERE " + SamePackage + " AND e.execution_id <= @execution_id ORDER BY e.execution_id DESC) AS r "
                + "CROSS APPLY (SELECT COUNT_BIG(CASE WHEN m.message_type IN (" + string.Join(", ", catalog.ErrorMessageTypes) + ") THEN 1 END) AS errors, "
                + "COUNT_BIG(CASE WHEN m.message_type IN (" + string.Join(", ", catalog.WarningMessageTypes) + ") THEN 1 END) AS warnings "
                + "FROM [catalog].[operation_messages] AS m WHERE m.operation_id = r.execution_id AND m.message_type IN (" + string.Join(", ", catalog.ErrorMessageTypes.Concat(catalog.WarningMessageTypes)) + ")) AS c "
                + "ORDER BY r.execution_id DESC;", true),
            ("SELECT TOP (1) e.execution_id FROM [catalog].[executions] AS e WHERE " + SamePackage + " AND e.execution_id > @execution_id ORDER BY e.execution_id;", false),
            ("SELECT TOP (@take) LEFT(x.package_path, @chars + 1), SUM(CAST(s.execution_duration AS bigint)) FROM [catalog].[executable_statistics] AS s "
                + "JOIN [catalog].[executables] AS x ON x.executable_id = s.executable_id AND x.execution_id = s.execution_id "
                + "WHERE s.execution_result = 0 AND s.execution_id IN (SELECT TOP (@runs) e.execution_id FROM [catalog].[executions] AS e WHERE " + SamePackage + " AND e.status = @succeeded "
                + "AND e.execution_id < @execution_id ORDER BY e.execution_id DESC) GROUP BY s.execution_id, x.executable_id, LEFT(x.package_path, @chars + 1) ORDER BY s.execution_id DESC, x.executable_id;", true),
            ("SELECT TOP (1) m.event_message_id, m.message_time, m.message_type, m.message_source_type, m.message_source_name, m.package_name, m.event_name, "
                + "LEFT(m.execution_path, @chars + 1), m.message_code, LEFT(m.message, @chars + 1) FROM [catalog].[event_messages] AS m "
                + "WHERE m.operation_id = @execution_id AND m.message_type IN (" + string.Join(", ", catalog.ErrorMessageTypes) + ") ORDER BY m.message_time ASC, m.event_message_id ASC;", false),
            ("SELECT TOP (@take) LEFT(ds.task_name, @chars + 1), LEFT(ds.dataflow_path_name, @chars + 1), LEFT(ds.source_component_name, @chars + 1), "
                + "LEFT(ds.destination_component_name, @chars + 1), SUM(CAST(ds.rows_sent AS bigint)), COUNT_BIG(*) "
                + "FROM [catalog].[execution_data_statistics] AS ds WHERE ds.execution_id = @execution_id "
                + "GROUP BY LEFT(ds.task_name, @chars + 1), LEFT(ds.dataflow_path_name, @chars + 1), LEFT(ds.source_component_name, @chars + 1), LEFT(ds.destination_component_name, @chars + 1) "
                + "ORDER BY SUM(CAST(ds.rows_sent AS bigint)) DESC, LEFT(ds.task_name, @chars + 1);", true),
            ("SELECT TOP (@take) LEFT(m.package_path, @chars + 1), MAX(LEFT(m.message_source_name, @chars + 1)), "
                + "MIN(CASE WHEN m.message_type = 30 THEN m.message_time END), "
                + "MAX(CASE WHEN m.message_type = 40 THEN m.message_time END), "
                + "COUNT_BIG(CASE WHEN m.message_type = 30 THEN 1 END), "
                + "COUNT_BIG(CASE WHEN m.message_type = 40 THEN 1 END), "
                + "MAX(CASE WHEN m.message_type = 130 THEN 1 ELSE 0 END) "
                + "FROM [catalog].[event_messages] AS m WHERE m.operation_id = @execution_id AND m.message_type IN (30, 40, 130) AND m.package_path IS NOT NULL "
                + "GROUP BY LEFT(m.package_path, @chars + 1) "
                + "ORDER BY MIN(CASE WHEN m.message_type = 30 THEN m.message_time END), LEFT(m.package_path, @chars + 1);", true)
        ];
    }

    /// <summary>Lean execution summary batch (ssis.execution with summaryOnly = true): overview, message counts by type,
    /// executables (with executable_guid) and summed statistics, parameters (sensitive values never read), earliest error,
    /// data flow statistics, and live PreExecute/PostExecute status. Omits TOP(5,001) event_messages, 30-run history and
    /// usual-duration medians for low-cost Execution Compare and SSIS Studio deep-link reads.</summary>
    public static (string Text, bool List)[] ExecutionSummary(SsisCatalog catalog) =>
    [
        (ExecutionOverview, false),
        ("SELECT TOP (@take) m.message_type, COUNT_BIG(*) FROM [catalog].[event_messages] AS m WHERE m.operation_id = @execution_id GROUP BY m.message_type ORDER BY m.message_type;", true),
        ("SELECT TOP (@take) LEFT(x.package_path, @chars + 1), LEFT(x.executable_name, @chars + 1), st.started, st.ended, st.duration, st.runs, st.failed, LEFT(x.executable_guid, 38) FROM [catalog].[executables] AS x "
            + "OUTER APPLY (SELECT MIN(s.start_time) AS started, MAX(s.end_time) AS ended, SUM(CAST(s.execution_duration AS bigint)) AS duration, COUNT_BIG(s.statistics_id) AS runs, "
            + "MAX(CASE WHEN s.execution_result = 1 THEN 1 ELSE 0 END) AS failed FROM [catalog].[executable_statistics] AS s WHERE s.execution_id = x.execution_id AND s.executable_id = x.executable_id) AS st "
            + "WHERE x.execution_id = @execution_id ORDER BY CASE WHEN st.started IS NULL THEN 1 ELSE 0 END, st.started, x.executable_id;", true),
        ("SELECT TOP (@take) p.object_type, p.parameter_name, p.parameter_data_type, CASE WHEN p.sensitive = 1 THEN NULL ELSE LEFT(CONVERT(nvarchar(4000), p.parameter_value), @chars + 1) END, "
            + "p.sensitive, p.required, p.value_set, p.runtime_override FROM [catalog].[execution_parameter_values] AS p WHERE p.execution_id = @execution_id ORDER BY p.object_type, p.parameter_name;", true),
        ("SELECT TOP (1) m.event_message_id, m.message_time, m.message_type, m.message_source_type, m.message_source_name, m.package_name, m.event_name, "
            + "LEFT(m.execution_path, @chars + 1), m.message_code, LEFT(m.message, @chars + 1) FROM [catalog].[event_messages] AS m "
            + "WHERE m.operation_id = @execution_id AND m.message_type IN (" + string.Join(", ", catalog.ErrorMessageTypes) + ") ORDER BY m.message_time ASC, m.event_message_id ASC;", false),
        ("SELECT TOP (@take) LEFT(ds.task_name, @chars + 1), LEFT(ds.dataflow_path_name, @chars + 1), LEFT(ds.source_component_name, @chars + 1), "
            + "LEFT(ds.destination_component_name, @chars + 1), SUM(CAST(ds.rows_sent AS bigint)), COUNT_BIG(*) "
            + "FROM [catalog].[execution_data_statistics] AS ds WHERE ds.execution_id = @execution_id "
            + "GROUP BY LEFT(ds.task_name, @chars + 1), LEFT(ds.dataflow_path_name, @chars + 1), LEFT(ds.source_component_name, @chars + 1), LEFT(ds.destination_component_name, @chars + 1) "
            + "ORDER BY SUM(CAST(ds.rows_sent AS bigint)) DESC, LEFT(ds.task_name, @chars + 1);", true),
        ("SELECT TOP (@take) LEFT(m.package_path, @chars + 1), MAX(LEFT(m.message_source_name, @chars + 1)), "
            + "MIN(CASE WHEN m.message_type = 30 THEN m.message_time END), "
            + "MAX(CASE WHEN m.message_type = 40 THEN m.message_time END), "
            + "COUNT_BIG(CASE WHEN m.message_type = 30 THEN 1 END), "
            + "COUNT_BIG(CASE WHEN m.message_type = 40 THEN 1 END), "
            + "MAX(CASE WHEN m.message_type = 130 THEN 1 ELSE 0 END) "
            + "FROM [catalog].[event_messages] AS m WHERE m.operation_id = @execution_id AND m.message_type IN (30, 40, 130) AND m.package_path IS NOT NULL "
            + "GROUP BY LEFT(m.package_path, @chars + 1) "
            + "ORDER BY MIN(CASE WHEN m.message_type = 30 THEN m.message_time END), LEFT(m.package_path, @chars + 1);", true)
    ];

    /// <summary>The package step (ssis.packageRuns): one package's newest runs, each with its error and warning counts from
    /// catalog.operation_messages (the catalogue's types), and the server's clock.</summary>
    public static (string Text, bool List)[] PackageRuns(SsisCatalog catalog) =>
    [
        ("SELECT TOP (@take) e.execution_id, e.status, e.created_time, e.start_time, e.end_time, e.caller_name, "
            + "(SELECT COUNT_BIG(*) FROM [catalog].[operation_messages] AS m WHERE m.operation_id = e.execution_id AND m.message_type IN (" + string.Join(", ", catalog.ErrorMessageTypes) + ")), "
            + "(SELECT COUNT_BIG(*) FROM [catalog].[operation_messages] AS m WHERE m.operation_id = e.execution_id AND m.message_type IN (" + string.Join(", ", catalog.WarningMessageTypes) + ")), "
            + "SYSDATETIMEOFFSET() FROM [catalog].[executions] AS e WHERE e.folder_name = @folder AND e.project_name = @project AND e.package_name = @package ORDER BY e.execution_id DESC;", true)
    ];

    /// <summary>The project a project or package describe reads, by folder and project name.</summary>
    private const string ProjectLookup = "DECLARE @project_id bigint;\n"
        + "SELECT @project_id = p.project_id FROM [catalog].[projects] AS p JOIN [catalog].[folders] AS f ON f.folder_id = p.folder_id WHERE f.name = @folder AND p.name = @project;";

    /// <summary>A project's (object type 20) or package's (30) parameters. A sensitive parameter's values are never read.</summary>
    private static string Parameters(string objectType, string objectName) =>
        "SELECT TOP (@take) op.parameter_name, op.data_type, op.required, op.sensitive, op.description, CASE WHEN op.sensitive = 1 THEN NULL ELSE op.design_default_value END, "
        + "CASE WHEN op.sensitive = 1 THEN NULL ELSE op.default_value END, op.value_type, op.value_set, op.referenced_variable_name FROM [catalog].[object_parameters] AS op "
        + "WHERE op.project_id = @project_id AND op.object_type = " + objectType + " AND op.object_name = " + objectName + " ORDER BY op.parameter_name;";

    /// <summary>The names the profile looks up, the roles it checks, a LIKE filter's wildcard and escape, and how a list
    /// parameter is read (an xml parameter's /i nodes as int or bigint, D-ssis 4.6): the only string literals SSIS statements may hold.</summary>
    private static readonly HashSet<string> Literals = ["'R'", "'A'", "N'%'", "N'\\'","N'catalog'", "N'customized_logging_levels'", "N'worker_agents'", "N'event_messages'", "N'event_message_guid'", "N'executions'",
        "N'executed_count'", "N'get_operation_log_size'", "N'check_schema_version'", "N'sysadmin'", "N'ssis_admin'", "N'ssis_logreader'", "'.'", "'/i'", "'int'", "'bigint'"];
    /// <summary>Metadata functions ignore the isolation level, so behind uncommitted DDL they wait out LOCK_TIMEOUT and fail with
    /// 1222, and HAS_PERMS_BY_NAME answers 0 (D-ssis 1.6; <see cref="CatalogSql.Builtins"/>).</summary>
    private static readonly string[] Builtins = [.. CatalogSql.Builtins, "OBJECT_ID(", "DB_ID(", "DB_NAME(", "COL_LENGTH(", "HAS_DBACCESS(", "HAS_PERMS_BY_NAME(", "SCHEMA_ID(", "TYPE_ID("];
    private static readonly string[] Writes = ["INSERT", "UPDATE", "DELETE", "MERGE", "EXEC", "EXECUTE", "CREATE", "ALTER", "DROP", "TRUNCATE", "GRANT", "DENY", "REVOKE", "INTO", "WAITFOR"];

    [GeneratedRegex(@"N?'(?:[^']|'')*'")]
    private static partial Regex LiteralPattern();
    [GeneratedRegex(@"\b(?:(?:TRY_)?CAST\s*\([^;]*?\bAS\s+(?:small)?datetime|(?:TRY_)?CONVERT\s*\(\s*(?:small)?datetime)\b(?!2|offset)", RegexOptions.IgnoreCase)]
    private static partial Regex DateTimeCast();
    [GeneratedRegex(@"\b[A-Z_]+\b", RegexOptions.IgnoreCase)]
    private static partial Regex Words();

    /// <summary>Problems with one rendered statement; empty when it passes (D-ssis 4.6). <paramref name="list"/>: it lists rows,
    /// so it is TOP (@take)-bounded and ordered.</summary>
    public static List<string> Lint(string text, bool list)
    {
        var problems = new List<string>();
        foreach (var builtin in CatalogSql.Uses(text, Builtins)) problems.Add("uses " + builtin);
        problems.AddRange(CatalogSql.SecretUses(text));
        problems.AddRange(CatalogSql.GluedNumbers(text));
        if (DateTimeCast().IsMatch(text)) problems.Add("converts a datetimeoffset to datetime, which drops its offset");
        if (text.Contains("sp_executesql", StringComparison.OrdinalIgnoreCase) || text.Contains("EXEC (", StringComparison.OrdinalIgnoreCase)
            || text.Contains("EXEC(", StringComparison.OrdinalIgnoreCase) || text.Contains("EXEC @", StringComparison.OrdinalIgnoreCase)) problems.Add("runs dynamic SQL");
        if (text.Contains("SYNCHRONIZED", StringComparison.OrdinalIgnoreCase)) problems.Add("names SYNCHRONIZED");
        var unquoted = LiteralPattern().Replace(text, "''");
        foreach (var word in Words().Matches(unquoted).Select(match => match.Value.ToUpperInvariant()).Distinct())
            if (Writes.Contains(word)) problems.Add("is not a read: " + word);
        foreach (Match literal in LiteralPattern().Matches(text))
            if (!Literals.Contains(literal.Value)) problems.Add("has the literal " + literal.Value);
        if (list && (!text.Contains("SELECT TOP (@take) ", StringComparison.Ordinal) || !text.Contains(" ORDER BY ", StringComparison.Ordinal))) problems.Add("is not a TOP (@take) listing");
        return problems;
    }

    [GeneratedRegex(@"\bEXEC(?:UTE)?\b\s*(?:@start_result\s*=\s*)?(\S*)", RegexOptions.IgnoreCase)]
    private static partial Regex Calls();
    [GeneratedRegex(@"^\[catalog\]\.\[([a-z_]+)\]$")]
    private static partial Regex CatalogProcedure();

    /// <summary>Problems with one write template; empty when it passes (D-ssis 4.6): it calls only the catalog procedures its
    /// verb allows, by their bracketed names, and holds no literal, dynamic SQL, SYNCHRONIZED, metadata built-in, or DML and DDL
    /// of its own. Every change is the catalog's procedures' to make.</summary>
    public static List<string> LintWrite(string text, IReadOnlyList<string> procedures)
    {
        var problems = new List<string>();
        foreach (var builtin in CatalogSql.Uses(text, Builtins)) problems.Add("uses " + builtin);
        problems.AddRange(CatalogSql.SecretUses(text));
        problems.AddRange(CatalogSql.GluedNumbers(text));
        if (text.Contains("sp_executesql", StringComparison.OrdinalIgnoreCase)) problems.Add("runs dynamic SQL");
        if (text.Contains("SYNCHRONIZED", StringComparison.OrdinalIgnoreCase)) problems.Add("names SYNCHRONIZED");
        foreach (Match literal in LiteralPattern().Matches(text)) problems.Add("has the literal " + literal.Value);
        var unquoted = LiteralPattern().Replace(text, "''");
        var calls = Calls().Matches(unquoted).Select(match => match.Groups[1].Value).ToList();
        if (calls.Count == 0) problems.Add("calls no catalog procedure");
        foreach (var call in calls)
        {
            var name = CatalogProcedure().Match(call);
            if (!name.Success) problems.Add(call.Length == 0 || call[0] is '(' or '@' ? "runs dynamic SQL" : "calls " + call + ", which is not a catalog procedure");
            else if (!procedures.Contains(name.Groups[1].Value, StringComparer.Ordinal)) problems.Add("calls catalog." + name.Groups[1].Value + ", which its verb does not allow");
        }
        foreach (var word in Words().Matches(unquoted).Select(match => match.Value.ToUpperInvariant()).Distinct())
            if (word is not ("EXEC" or "EXECUTE") && Writes.Contains(word)) problems.Add("writes on its own: " + word);
        return problems;
    }

    /// <summary>Every statement this file renders, for the lint: the profile, the state check, the write preflight, each
    /// view's statements for each band and feature set, and the run page's and the package step's. Write templates have their own lint (<see cref="LintWrite"/>).</summary>
    public static IEnumerable<(string Id, string Text, bool List)> All(IEnumerable<string> views)
    {
        yield return ("profile", ProfilePrologue + Profile, false);
        yield return ("catalogState", CatalogState, false);
        yield return ("operationPreflight", OperationPreflight, false);
        yield return ("stopExecutionPreflight", StopExecutionPreflight, false);
        yield return ("packageExecutePreflight", PackageExecutePreflight, false);
        yield return ("catalogPropertiesPreflight", CatalogPropertiesPreflight, true);
        yield return ("referencePreflight", ReferencePreflight, false);
        foreach (var prologue in new[] { ReadPrologue(false), ReadPrologue(true) }) yield return ("readPrologue", prologue, false);
        foreach (var view in views)
            for (var band = 13; band <= ExplorerCatalog.MaxBand; band++)
                foreach (var features in SsisFeatures.Every())
                    foreach (var (statement, index) in Statements(view, new SsisRender(band, features)).Select((statement, index) => (statement, index)))
                        yield return (view + " " + band + " " + features + " #" + index, statement.Text, statement.List);
        foreach (var (statement, index) in Execution(SsisCatalog.Current).Select((statement, index) => (statement, index)))
            yield return ("execution #" + index, statement.Text, statement.List);
        foreach (var (statement, index) in ExecutionSummary(SsisCatalog.Current).Select((statement, index) => (statement, index)))
            yield return ("executionSummary #" + index, statement.Text, statement.List);
        foreach (var (statement, index) in PackageRuns(SsisCatalog.Current).Select((statement, index) => (statement, index)))
            yield return ("packageRuns #" + index, statement.Text, statement.List);
    }
}
