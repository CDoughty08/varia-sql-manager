using System.Text.Json;
using System.Text.RegularExpressions;
using Varia.Backend.Protocol;
using Varia.Backend.Results;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Deployment;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline checks for PR 7D (Live <c>SSISDB</c> Environment Matrix):
/// SQL lint &amp; manifest column parity, strict <c>(folderName, environmentName)</c> &amp;
/// <c>(objectType, objectName, parameterName)</c> keying, all 13 canonical <c>SSISDB</c> types
/// + unsupported type refusal, all 7 cell statuses, real-<c>SSISDB</c> T-SQL generation
/// (<c>DECLARE @v_N sql_variant = CAST(...);</c>, dynamic <c>decimal(p, s)</c>, <c>nvarchar(4000)</c>,
/// <c>&gt; 4000</c>-char &amp; <c>UInt64 &gt; Int64.MaxValue</c> refusal, sensitive <c>-- TODO</c> placeholders),
/// and Workspace Trust / SensitiveMethods enforcement.
/// </summary>
internal static partial class SsisEnvMatrixChecks
{
    public const string Argument = "--ssis-env-matrix-checks";

    [GeneratedRegex(@"\[catalog\]\.\[(\w+)\]\s+AS\s+(\w+)")]
    private static partial Regex CatalogAlias();

    [GeneratedRegex(@"\b(\w+)\.\[(\w+)\]")]
    private static partial Regex AliasBracketColumn();

    /// <summary>Which local parameters are sensitive is read whatever the matrix shows; what cannot be read masks everything.</summary>
    private static void CheckLocalSensitivity(Action<bool, string> check, SsisEnvMatrixService service)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-env-matrix-local-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var prms = new ProjectParamsDocument();
            prms.Parameters.Add(new SsisProjectParameter { Name = "ApiKey", Id = "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}", DataType = 18, Sensitive = true, Value = "x" });
            prms.Parameters.Add(new SsisProjectParameter { Name = "Plain", Id = "{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}", DataType = 18, Value = "y" });
            File.WriteAllText(Path.Combine(dir, "Project.params"), ProjectParamsSerializer.Write(prms));
            var pkg = new DtsxPackage { ObjectName = "Main", DtsId = "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}" };
            pkg.PackageParameters.Add(new DtsxPackageParameter { ObjectName = "Token", DtsId = "{11111111-1111-1111-1111-111111111111}", DataType = 8, Sensitive = true });
            File.WriteAllText(Path.Combine(dir, "Main.dtsx"), DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit));
            var project = new SsisProject { Name = "P", Packages = { new SsisProjectPackageEntry { Name = "Main.dtsx", RelativePath = "Main.dtsx" } } };
            (int Shown, bool Both, bool Unreadable, int Warnings) Read(bool locked, bool packages)
            {
                var warnings = new List<string>();
                var read = service.ReadLocalParameters(project, SsisPathGuard.CanonicalizeRoot(dir), locked, null, locked, packages, warnings, CancellationToken.None);
                return (read.Shown.Count, read.Sensitive.SetEquals([new(20, "P", "ApiKey"), new(30, "Main.dtsx", "Token")]), read.Unreadable, warnings.Count);
            }
            var all = Read(false, true);
            var withoutPackages = Read(false, false);
            var locked = Read(true, true);
            check(all == (3, true, false, 0) && withoutPackages == (2, true, false, 0) && locked == (0, true, false, 1),
                $"the local sensitive parameters are read with package parameters left out and with the project locked ({all}; {withoutPackages}; {locked})");

            project.ProtectionLevel = SsisProtectionLevel.EncryptAllWithPassword;
            var encryptedProject = Read(true, false);
            project.ProtectionLevel = SsisProtectionLevel.DontSaveSensitive;
            const string Encrypted = "<EncryptedData Salt=\"AA==\" IV=\"AA==\">AA==</EncryptedData>";
            File.WriteAllText(Path.Combine(dir, "Main.dtsx"), Encrypted);
            var encryptedPackage = Read(false, false);
            var partial = service.ReadLocalParameters(project, SsisPathGuard.CanonicalizeRoot(dir), false, null, false, true, [], CancellationToken.None);
            CheckMaskedCreates(check, partial.Shown, partial.Sensitive, partial.Unreadable);
            File.WriteAllText(Path.Combine(dir, "Main.dtsx"), "<broken");
            var brokenPackage = Read(false, false);
            // A user key leaves only the Encrypted mark: on the root it hides everything, on a value it hides that value alone.
            File.WriteAllText(Path.Combine(dir, "Main.dtsx"), """<DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="4" Encrypted="1">AA==</DTS:Executable>""");
            var userKeyPackage = Read(false, false);
            File.WriteAllText(Path.Combine(dir, "Main.dtsx"), DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit).Replace("</DTS:Executable>",
                "<DTS:Property DTS:Name=\"Sealed\" Encrypted=\"1\">AA==</DTS:Property></DTS:Executable>", StringComparison.Ordinal));
            var userKeyValue = Read(false, false);
            File.Delete(Path.Combine(dir, "Main.dtsx"));
            File.WriteAllText(Path.Combine(dir, "Project.params"), """<SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" Encrypted="1">AA==</SSIS:Parameters>""");
            var userKeyParams = Read(false, false);
            project.ProtectionLevel = SsisProtectionLevel.EncryptAllWithUserKey;
            File.Delete(Path.Combine(dir, "Project.params"));
            var userKeyProject = Read(false, false);
            project.ProtectionLevel = SsisProtectionLevel.DontSaveSensitive;
            check(userKeyPackage.Unreadable && userKeyParams.Unreadable && userKeyProject.Unreadable && userKeyValue == (2, true, false, 0),
                $"files encrypted as a whole with a user key are unreadable, a file with one encrypted value is not ({userKeyPackage}; {userKeyParams}; {userKeyProject}; {userKeyValue})");
            File.WriteAllText(Path.Combine(dir, "Project.params"), Encrypted);
            var encryptedParams = Read(false, false);
            check(encryptedProject.Unreadable && encryptedPackage.Unreadable && brokenPackage.Unreadable && encryptedParams.Unreadable && encryptedParams.Warnings == 1,
                $"an encrypted project, package or Project.params and a package that cannot be read are reported as unreadable ({encryptedProject}; {encryptedPackage}; {brokenPackage}; {encryptedParams})");
        }
        finally { Directory.Delete(dir, recursive: true); }
    }

    private static void CheckMaskedCreates(Action<bool, string> check, List<SsisEnvLocalParam> local,
        HashSet<SsisEnvParamKey> sensitive, bool unreadable)
    {
        const string Literal = "HIDDEN_SERVER_LITERAL";
        SsisEnvMatrixComparison Compare(List<SsisEnvVariable> variables) => SsisEnvMatrixComparer.Compare("Fin", local,
            [new(20, "P", "Plain", "String", false, false, null, Literal, "V", true, null),
             new(20, "P", "ApiKey", "String", true, false, null, null, "V", true, null)],
            [], [new("Fin", "Dev")], variables, sensitive, unreadable);
        var matrix = Compare([]);
        check(unreadable && matrix.Rows.Count == 2
            && !matrix.Rows.Single(row => row.ParameterName == "Plain").Sensitive
            && matrix.Rows.Single(row => row.ParameterName == "ApiKey").Sensitive
            && matrix.Rows.All(row => row.Cells.Single() is { ValueMasked: true, HasVariable: false, NeedsBinding: false })
            && !JsonSerializer.Serialize(matrix).Contains(Literal, StringComparison.Ordinal),
            "an unreadable package masks both server literals without changing either parameter's sensitivity");

        var variables = new List<SsisEnvVariable>();
        foreach (var row in matrix.Rows)
        {
            var op = new SsisEnvSyncOperation(SsisEnvSyncOpKind.CreateVariable, "Fin", EnvironmentName: "Dev",
                VariableName: row.ParameterName, DataType: row.DataType, Sensitive: row.Sensitive, WriteOnly: row.Cells.Single().ValueMasked);
            using var command = new Microsoft.Data.SqlClient.SqlCommand();
            SsisEnvMatrixService.ConfigureStep(command, op, "fresh", op.DataType);
            var catalogFlag = (bool)command.Parameters["@sensitive"].Value;
            check(catalogFlag == row.Sensitive && command.Parameters["@value"].Value is "fresh",
                $"Create sends the catalog sensitivity and fresh replacement for {row.ParameterName}");
            variables.Add(new("Fin", "Dev", row.ParameterName, row.DataType, catalogFlag, "fresh"));
        }
        check(Compare(variables).Rows.All(row => row.Cells.Single() is { HasVariable: true, ValueMasked: true, NeedsBinding: true }),
            "the new public and sensitive variables compare without a sensitivity mismatch");
    }

    /// <summary>
    /// A plain environment variable that a sensitive parameter uses is masked in every branch of the comparer, whichever
    /// side (local or deployed) says sensitive, and the comparison still gets its status.
    /// </summary>
    private static void CheckSensitiveMasking(Action<bool, string> check, JsonSerializerOptions json)
    {
        const string Secret = "PLAIN_VARIABLE_VALUE";
        static SsisEnvLocalParam Local(string name, bool sensitive, string type = "String", bool supported = true, string? value = "local-default") =>
            new(20, "Etl", name, type, supported, sensitive, false, true, value);
        static SsisEnvRemoteParam Remote(string name, bool sensitive, string? variable, string type = "String", string? literal = null) =>
            new(20, "Etl", name, type, sensitive, false, null, literal, variable is null ? "V" : "R", variable is not null || literal is not null, variable);
        SsisEnvMatrixComparison Compare(List<SsisEnvLocalParam> local, List<SsisEnvRemoteParam> remote, params SsisEnvVariable[] variables) =>
            SsisEnvMatrixComparer.Compare("Fin", local, remote, [], [new("Fin", "Dev"), new("Fin", "Prod")], variables);
        static SsisEnvVariable Var(string name, bool sensitive = false, string type = "String", string value = Secret, string environment = "Dev") =>
            new("Fin", environment, name, type, sensitive, value);

        (string Name, SsisEnvMatrixComparison Result, SsisEnvCellStatus Status)[] cases =
        [
            ("unsupported type, local sensitive", Compare([Local("P", true, "UInt16", supported: false)], [], Var("P")), SsisEnvCellStatus.TypeMismatch),
            ("unsupported type, deployed sensitive", Compare([Local("P", false, "UInt16", supported: false)], [Remote("P", true, "V")], Var("V")), SsisEnvCellStatus.TypeMismatch),
            ("local and deployed types differ, local sensitive", Compare([Local("P", true, "Int32")], [Remote("P", false, "V")], Var("V")), SsisEnvCellStatus.TypeMismatch),
            ("local and deployed types differ, deployed sensitive", Compare([Local("P", false, "Int32")], [Remote("P", true, "V")], Var("V")), SsisEnvCellStatus.TypeMismatch),
            ("only the local parameter sensitive", Compare([Local("P", true)], [Remote("P", false, "V")], Var("V")), SsisEnvCellStatus.SensitivityMismatch),
            ("only the deployed parameter sensitive", Compare([Local("P", false)], [Remote("P", true, "V")], Var("V")), SsisEnvCellStatus.SensitivityMismatch),
            ("variable type differs", Compare([Local("P", true, "Int32")], [], Var("P")), SsisEnvCellStatus.TypeMismatch),
            ("matched by name, not deployed", Compare([Local("P", true)], [], Var("P")), SsisEnvCellStatus.SensitivityMismatch),
            ("bound, both sides sensitive", Compare([Local("P", true)], [Remote("P", true, "V")], Var("V")), SsisEnvCellStatus.SensitivityMismatch),
            ("only deployed, bound", Compare([], [Remote("P", true, "V")], Var("V")), SsisEnvCellStatus.SensitivityMismatch),
            ("bound to a sensitive variable", Compare([Local("P", true)], [Remote("P", true, "V")], Var("V", sensitive: true)), SsisEnvCellStatus.OverrideActive),
            ("plain parameter, sensitive variable", Compare([Local("P", false)], [Remote("P", false, "V")], Var("V", sensitive: true)), SsisEnvCellStatus.SensitivityMismatch),
        ];
        foreach (var (name, result, status) in cases)
        {
            var cell = result.Rows.Single(r => r.ParameterName == "P").Cells[0];
            check(cell.Status == status && cell is { DisplayValue: "[Sensitive]", ValueMasked: true, HasVariable: true }
                && !JsonSerializer.Serialize(result, json).Contains(Secret, StringComparison.Ordinal),
                $"environment matrix masks a sensitive parameter's variable and keeps its status: {name} ({cell.Status}, {cell.DisplayValue})");
        }

        var deployedOnly = Compare([Local("P", false, value: "LOCAL_PLAIN")], [Remote("P", true, "V")], Var("V")).Rows.Single();
        check(deployedOnly is { Sensitive: true, LocalDisplayValue: "[Sensitive]" },
            "a parameter that is sensitive only on the server is a sensitive row, its local value masked too");

        var connection = new SsisEnvRemoteParam(30, "Load.dtsx", "CM.Output.ConnectionString", "String",
            false, false, "Data Source=Reports;Initial Catalog=Warehouse", null, "V", false, null);
        var remoteDefaults = Compare([], [connection, connection with { ParameterName = "CM.Output.Timeout",
            DataType = "Int32", DesignDefaultValue = "30" }]);
        check(remoteDefaults.Rows.All(r => !r.HasLocalDefinition && r.LocalDisplayValue is null)
            && JsonSerializer.Serialize(remoteDefaults, json).Contains(connection.DesignDefaultValue!, StringComparison.Ordinal)
            && JsonSerializer.Serialize(remoteDefaults, json).Contains("\"deployedDesignDefaultValue\":\"30\"", StringComparison.Ordinal),
            "remote-only connection manager design defaults reach the matrix without becoming local design values");
        foreach (var protectedDefaults in new[]
        {
            Compare([], [connection with { Sensitive = true, DesignDefaultValue = Secret }]),
            Compare([Local("P", true)], [Remote("P", false, null) with { DesignDefaultValue = Secret }]),
            Compare([], [connection with { DesignDefaultValue = $"Data Source=Reports;Password={Secret}" }]),
            SsisEnvMatrixComparer.Compare("Fin", [], [connection with { DesignDefaultValue = Secret }], [],
                [new("Fin", "Dev")], [], maskAllValues: true)
        })
            check(!JsonSerializer.Serialize(protectedDefaults, json).Contains(Secret, StringComparison.Ordinal),
                "deployed defaults never disclose sensitive, locked or credential-bearing values");

        // Another parameter that uses the same variable must not show, or confirm through Matched, what the sensitive one hides.
        var shared = Compare(
            [Local("Secret", true), Local("Bound", false, value: Secret), Local("V", false, value: Secret)],
            [Remote("Secret", true, "V"), Remote("Bound", false, "v")],
            Var("V"));
        var bound = shared.Rows.Single(r => r.ParameterName == "Bound").Cells[0];
        var named = shared.Rows.Single(r => r.ParameterName == "V").Cells[0];
        check(bound is { Status: SsisEnvCellStatus.OverrideActive, DisplayValue: "[Sensitive]", ValueMasked: true, NeedsBinding: false }
            && named is { Status: SsisEnvCellStatus.OverrideActive, DisplayValue: "[Sensitive]", ValueMasked: true, NeedsBinding: true },
            "a variable of a sensitive parameter stays masked for the plain parameters that use it, and is never reported as matched");

        // A sensitive parameter that is not a row of its own still hides its variable: in the parameters that share it, and as an orphan.
        SsisEnvMatrixComparison Hidden(IReadOnlySet<SsisEnvParamKey>? keys, bool all, params SsisEnvVariable[] variables) => SsisEnvMatrixComparer.Compare(
            "Fin", [], [new(30, "Main.dtsx", "Token", "String", false, false, null, null, "R", true, "V"), Remote("Bound", false, "V")], [], [new("Fin", "Dev")], variables, keys, all);
        var tokenKeys = new HashSet<SsisEnvParamKey> { new(30, "main.dtsx", "token"), new(30, "Main.dtsx", "Undeployed") };
        var hidden = Hidden(tokenKeys, false, Var("V"), Var("Undeployed"), Var("Other", value: "shown"));
        check(!JsonSerializer.Serialize(hidden, json).Contains(Secret, StringComparison.Ordinal)
            && hidden.Rows.Single(r => r.ParameterName == "Token") is { Sensitive: true, HasLocalDefinition: false }
            && hidden.Rows.Single(r => r.ParameterName == "Bound").Cells[0].ValueMasked
            && hidden.Rows.Single(r => r.ParameterName == "Undeployed").Cells[0].ValueMasked
            && hidden.Rows.Single(r => r.ParameterName == "Other").Cells[0] is { DisplayValue: "shown", ValueMasked: false },
            "a local sensitive parameter that is left out of the comparison still masks its variable everywhere");
        var cut = Hidden(null, false, Var("Cut") with { UsedBySensitive = true }, Var("V") with { UsedBySensitive = true });
        check(!JsonSerializer.Serialize(cut, json).Contains(Secret, StringComparison.Ordinal) && cut.Rows.SelectMany(r => r.Cells).All(c => c.ValueMasked),
            "a variable the server says a sensitive parameter uses is masked when that parameter was not read");
        var literalOfUnknown = SsisEnvMatrixComparer.Compare("Fin", [], [Remote("P", false, null, literal: Secret)], [], [new("Fin", "Dev")], [], maskAllValues: true);
        check(!JsonSerializer.Serialize(Hidden(null, true, Var("V"), Var("O")), json).Contains(Secret, StringComparison.Ordinal)
            && !JsonSerializer.Serialize(literalOfUnknown, json).Contains(Secret, StringComparison.Ordinal) && literalOfUnknown.Rows.Single().Cells[0].ValueMasked,
            "every variable and server literal is masked when the local sensitivity could not be read");

        var literal = Compare([Local("P", true)], [Remote("P", false, null, literal: Secret)]).Rows.Single();
        var literalJson = JsonSerializer.Serialize(literal, json);
        check(!literalJson.Contains(Secret, StringComparison.Ordinal) && literal.Cells[0].DisplayValue is null,
            "a server literal of a parameter that is sensitive only locally is not sent");

        var orphan = Compare([], [], Var("O", sensitive: true), Var("O", environment: "Prod")).Rows.Single();
        check(orphan.Sensitive && orphan.Cells.All(c => c is { DisplayValue: "[Sensitive]", ValueMasked: true }),
            "an orphan variable that is sensitive in one environment masks its whole row");

        var plain = Compare([Local("P", false, value: Secret), Local("Q", false)], [Remote("P", false, "V"), Remote("Q", false, "W")], Var("V"), Var("W", value: "other"), Var("O", value: "orphan"));
        check(plain.Rows.Single(r => r.ParameterName == "P").Cells[0] is { Status: SsisEnvCellStatus.Matched, DisplayValue: Secret, ValueMasked: false }
            && plain.Rows.Single(r => r.ParameterName == "Q").Cells[0] is { Status: SsisEnvCellStatus.OverrideActive, DisplayValue: "other", ValueMasked: false }
            && plain.Rows.Single(r => r.ParameterName == "O").Cells[0] is { DisplayValue: "orphan", ValueMasked: false },
            "values that nothing marks sensitive are still shown and compared");
    }

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        // 1. Constant parameterized SQL lint & manifest.json column parity
        var lintIssues = SsisEnvMatrixSql.LintAll();
        check(lintIssues.Count == 0, "SsisEnvMatrixSql.LintAll passes for all read and write templates: " + string.Join("; ", lintIssues));

        check(SsisEnvMatrixSql.Lint("SELECT TOP (@take) f.[name] FROM [SSISDB].[catalog].[folders] AS f ORDER BY f.[name];", isList: true).Count > 0,
            "SsisEnvMatrixSql.Lint rejects hardcoded SSISDB");
        check(SsisEnvMatrixSql.Lint("SELECT f.[name] FROM [catalog].[folders] AS f ORDER BY f.[name];", isList: true).Count > 0,
            "SsisEnvMatrixSql.Lint rejects unbounded listing without TOP (@take)");
        check(SsisEnvMatrixSql.Lint("SELECT TOP (@take) p.[design_default_value], p.[default_value] FROM [catalog].[object_parameters] AS p ORDER BY p.[parameter_name];", isList: true).Count > 0,
            "SsisEnvMatrixSql.Lint rejects unguarded sensitive read on catalog.object_parameters");
        check(SsisEnvMatrixSql.Lint("SELECT TOP (@take) v.[name], v.[value] FROM [catalog].[environment_variables] AS v ORDER BY v.[name];", isList: true).Count > 0,
            "SsisEnvMatrixSql.Lint rejects unguarded sensitive read on catalog.environment_variables");
        check(SsisEnvMatrixSql.Lint("EXEC [catalog].[delete_folder] @folder_name = @folder_name;", isWrite: true).Count > 0,
            "SsisEnvMatrixSql.Lint rejects non-allowlisted catalog write procedure");

        var manifest = SsisManifest.Parse(File.ReadAllText(SsisManifest.PathOf()));
        var shape = manifest.Catalogs[^1];
        var badCols = new List<string>();
        foreach (var (name, sql, _, isWrite) in SsisEnvMatrixSql.AllStatements)
        {
            if (isWrite) continue;
            var aliases = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (Match m in CatalogAlias().Matches(sql)) aliases[m.Groups[2].Value] = m.Groups[1].Value;
            foreach (Match m in AliasBracketColumn().Matches(sql))
            {
                if (!aliases.TryGetValue(m.Groups[1].Value, out var viewName)) continue;
                var col = m.Groups[2].Value;
                if (!shape.Views.TryGetValue(viewName, out var cols) || !cols.Any(c => string.Equals(c.Name, col, StringComparison.Ordinal)))
                    badCols.Add($"{name}: [catalog].[{viewName}].[{col}]");
            }
        }
        check(badCols.Count == 0, "SsisEnvMatrixSql references only exact manifest.json column names: " + string.Join(", ", badCols));

        // 2. Canonical type mapping covering all 13 legal SSISDB types pinned in manifest.json
        check(SsisEnvDataTypes.LegalSsisdbTypes.Count == 13
            && SsisEnvDataTypes.LegalSsisdbTypes.Order(StringComparer.Ordinal).SequenceEqual(shape.TypeMapping.Keys.Order(StringComparer.Ordinal)),
            "SsisEnvDataTypes pins the exact 13 legal SSISDB types from manifest.json");

        var projectCodes = new[] { 3, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15, 16, 18 };
        var mappedFromProject = projectCodes.Select(SsisEnvDataTypes.FromProjectParamTypeCode).ToList();
        check(mappedFromProject.All(x => x.Supported)
            && mappedFromProject.Select(x => x.TypeName).Order(StringComparer.Ordinal).SequenceEqual(SsisEnvDataTypes.LegalSsisdbTypes.Order(StringComparer.Ordinal)),
            "all 13 Project.params TypeCode values map cleanly to the 13 legal SSISDB types");

        var packageVarEnums = new[] { 2, 3, 4, 5, 7, 8, 11, 14, 16, 17, 19, 20, 21 };
        var mappedFromPkg = packageVarEnums.Select(SsisEnvDataTypes.FromPackageParamVarEnum).ToList();
        check(mappedFromPkg.All(x => x.Supported)
            && mappedFromPkg.Select(x => x.TypeName).Order(StringComparer.Ordinal).SequenceEqual(SsisEnvDataTypes.LegalSsisdbTypes.Order(StringComparer.Ordinal)),
            "all 13 .dtsx VARENUM values map cleanly to the 13 legal SSISDB types");

        check(!SsisEnvDataTypes.FromProjectParamTypeCode(8).Supported && SsisEnvDataTypes.FromProjectParamTypeCode(8).TypeName == "UInt16"
            && !SsisEnvDataTypes.FromProjectParamTypeCode(4).Supported && SsisEnvDataTypes.FromProjectParamTypeCode(4).TypeName == "Char"
            && !SsisEnvDataTypes.FromPackageParamVarEnum(18).Supported && !SsisEnvDataTypes.FromPackageParamVarEnum(13).Supported
            && !SsisEnvDataTypes.IsSupportedSsisdbType("UInt16") && !SsisEnvDataTypes.IsSupportedSsisdbType("Char"),
            "unsupported types UInt16, Char, and Object are explicitly flagged as unsupported");

        // 3. Keying & all 7 comparison statuses (Relative 'R' vs Absolute 'A' same-name envs + Project 20 vs Package 30 same-name params)
        var localParams = new List<SsisEnvLocalParam>
        {
            new(20, "SalesEtl", "BatchSize", "Int32", true, false, false, true, "1000"),
            new(30, "Load.dtsx", "BatchSize", "Int32", true, false, true, true, "500"),
            new(20, "SalesEtl", "ApiKey", "String", true, true, true, true, "MUST_NEVER_LEAK_LOCAL"),
            new(20, "SalesEtl", "Rate", "Decimal", true, false, false, true, "12.50"),
            new(20, "SalesEtl", "LegacyPort", "UInt16", false, false, false, true, "8080"),
            new(20, "SalesEtl", "OptionalTag", "String", true, false, false, true, "default"),
        };
        var remoteParams = new List<SsisEnvRemoteParam>
        {
            new(20, "SalesEtl", "BatchSize", "Int32", false, false, "1000", null, "R", true, "BatchSize"),
            new(30, "Load.dtsx", "BatchSize", "Int32", false, true, "500", null, "R", true, "PkgBatchSize"),
            new(20, "SalesEtl", "ApiKey", "String", true, true, "MUST_NEVER_LEAK_REMOTE", null, "R", true, "ApiKey"),
            new(20, "SalesEtl", "Rate", "Decimal", false, false, "12.50", null, "R", true, "Rate"),
        };
        var refs = new List<SsisEnvReference>
        {
            new(1, "R", "", "Prod"),        // Resolves to (Finance, Prod)
            new(2, "A", "Shared", "Prod"),  // Resolves to (Shared, Prod) — same env name, different folder!
        };
        var selected = new List<SsisEnvSelection>
        {
            new("Finance", "Prod"),
            new("Shared", "Prod"),
        };
        var envVars = new List<SsisEnvVariable>
        {
            // Finance/Prod
            new("Finance", "Prod", "BatchSize", "Int32", false, "1000"),                // Matched
            new("Finance", "Prod", "PkgBatchSize", "Int32", false, "2500"),             // OverrideActive
            new("Finance", "Prod", "ApiKey", "String", false, "NOT_SENSITIVE_BAD"),     // SensitivityMismatch
            new("Finance", "Prod", "Rate", "String", false, "12.50"),                   // TypeMismatch
            new("Finance", "Prod", "OrphanLegacy", "String", false, "old-val"),         // OrphanEnvVariable
            // Shared/Prod (separate folder, same env name!)
            new("Shared", "Prod", "BatchSize", "Int32", false, "9999"),                 // OverrideActive
            new("Shared", "Prod", "ApiKey", "String", true, "MUST_NEVER_LEAK_ENV"),     // OverrideActive (sensitive, masked!)
            // PkgBatchSize intentionally absent in Shared/Prod -> MissingRequired!
        };

        var cmp = SsisEnvMatrixComparer.Compare("Finance", localParams, remoteParams, refs, selected, envVars);
        check(cmp.Columns.Count == 2
            && cmp.Columns[0].ColumnId == "Finance/Prod" && cmp.Columns[0].ReferenceType == "R"
            && cmp.Columns[1].ColumnId == "Shared/Prod" && cmp.Columns[1].ReferenceType == "A"
            && cmp.Columns[0].DisplayLabel == "Prod (Finance)" && cmp.Columns[1].DisplayLabel == "Prod (Shared)",
            "environment columns key strictly by (folderName, environmentName) with Relative 'R' and Absolute 'A' disambiguation");

        var projBatch = cmp.Rows.Single(r => r.ObjectType == 20 && r.ParameterName == "BatchSize");
        var pkgBatch = cmp.Rows.Single(r => r.ObjectType == 30 && r.ObjectName == "Load.dtsx" && r.ParameterName == "BatchSize");
        var apiKeyRow = cmp.Rows.Single(r => r.ParameterName == "ApiKey");
        var rateRow = cmp.Rows.Single(r => r.ParameterName == "Rate");
        var portRow = cmp.Rows.Single(r => r.ParameterName == "LegacyPort");
        var optRow = cmp.Rows.Single(r => r.ParameterName == "OptionalTag");
        var orphanRow = cmp.Rows.Single(r => r.RowKind == "orphanEnvVariable" && r.ParameterName == "OrphanLegacy");

        check(projBatch.Cells[0].Status == SsisEnvCellStatus.Matched
            && projBatch.Cells[1].Status == SsisEnvCellStatus.OverrideActive
            && pkgBatch.Cells[0].Status == SsisEnvCellStatus.OverrideActive
            && pkgBatch.Cells[1].Status == SsisEnvCellStatus.MissingRequired
            && apiKeyRow.Cells[0].Status == SsisEnvCellStatus.SensitivityMismatch
            && apiKeyRow.Cells[1].Status == SsisEnvCellStatus.OverrideActive
            && rateRow.Cells[0].Status == SsisEnvCellStatus.TypeMismatch
            && portRow.Cells[0].Status == SsisEnvCellStatus.TypeMismatch
            && optRow.Cells[0].Status == SsisEnvCellStatus.UnreferencedLocalParam
            && orphanRow.Cells[0].Status == SsisEnvCellStatus.OrphanEnvVariable && orphanRow.Cells[0].HasVariable
            && !orphanRow.Cells[1].HasVariable,
            "comparer keys (objectType, objectName, parameterName) cleanly and produces all 7 statuses accurately");

        var serializedCmp = JsonSerializer.Serialize(cmp, json);
        check(!serializedCmp.Contains("MUST_NEVER_LEAK_LOCAL", StringComparison.Ordinal)
            && !serializedCmp.Contains("MUST_NEVER_LEAK_REMOTE", StringComparison.Ordinal)
            && !serializedCmp.Contains("MUST_NEVER_LEAK_ENV", StringComparison.Ordinal),
            "comparer output never leaks sensitive plaintext values from local, remote, or environment sources");

        CheckSensitiveMasking(check, json);

        // 4. SsisEnvSyncScriptGenerator — all 13 legal types, dynamic decimal(p, s), DECLARE @v_N sql_variant, QUOTENAME vs N'...'
        var all13Ops = new List<SsisEnvSyncOperation>
        {
            new(SsisEnvSyncOpKind.CreateEnvironment, "Fin's Folder", EnvironmentName: "Prod", EnvironmentDescription: "Prod's Env"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vBool", DataType: "Boolean", Value: "true"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vByte", DataType: "Byte", Value: "255"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vSByte", DataType: "SByte", Value: "-128"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vInt16", DataType: "Int16", Value: "-32000"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vInt32", DataType: "Int32", Value: "42"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vInt64", DataType: "Int64", Value: "9000000000000"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vUInt32", DataType: "UInt32", Value: "4294967295"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vUInt64", DataType: "UInt64", Value: "9223372036854775807"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vSingle", DataType: "Single", Value: "3.5"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vDouble", DataType: "Double", Value: "3.1415926535"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vDecSmall", DataType: "Decimal", Value: "0.0000000123"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vDecWide", DataType: "Decimal", Value: "12345678901234567890.12345678"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vDec38", DataType: "Decimal", Value: "12345678901234567890123456789012345678"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vDateTime", DataType: "DateTime", Value: "2026-12-05T14:30:00.1234567"),
            new(SsisEnvSyncOpKind.CreateVariable, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vString", DataType: "String", Value: "O'Brien"),
            new(SsisEnvSyncOpKind.SetVariableValue, "Fin's Folder", EnvironmentName: "Prod", VariableName: "vSecret", DataType: "String", Sensitive: true, Value: "SUPER_SECRET_NEVER_PRINT"),
            new(SsisEnvSyncOpKind.BindParameterToEnvVar, "Fin's Folder", ProjectName: "SalesEtl", ObjectType: 20, ParameterName: "BatchSize", ReferencedVariableName: "vInt32"),
            new(SsisEnvSyncOpKind.SetParameterLiteral, "Fin's Folder", ProjectName: "SalesEtl", ObjectType: 30, ObjectName: "Load.dtsx", ParameterName: "Label", DataType: "String", Value: "Run1"),
        };

        var gen = SsisEnvSyncScriptGenerator.Generate(all13Ops, catalogDatabase: "SSIS]DB");
        check(gen.Refusals.Count == 0 && gen.OperationCount == all13Ops.Count && gen.SensitivePlaceholderCount == 1,
            "sync generator produces valid script for all 13 SSISDB types + sensitive placeholder with 0 refusals");

        check(gen.Script.Contains("USE [SSIS]]DB];", StringComparison.Ordinal)
            && gen.Script.Contains("@folder_name = N'Fin''s Folder'", StringComparison.Ordinal)
            && gen.Script.Contains("@environment_description = N'Prod''s Env'", StringComparison.Ordinal)
            && !gen.Script.Contains("@folder_name = [", StringComparison.Ordinal),
            "sync generator uses QUOTENAME strictly for identifiers and N'...' for string proc parameters");

        check(gen.Script.Contains("DECLARE @v_1 sql_variant = CAST(1 AS bit);", StringComparison.Ordinal)
            && gen.Script.Contains("CAST(255 AS tinyint)", StringComparison.Ordinal)
            && gen.Script.Contains("CAST(-128 AS smallint)", StringComparison.Ordinal)
            && gen.Script.Contains("CAST(-32000 AS smallint)", StringComparison.Ordinal)
            && gen.Script.Contains("CAST(42 AS int)", StringComparison.Ordinal)
            && gen.Script.Contains("CAST(9000000000000 AS bigint)", StringComparison.Ordinal)
            && gen.Script.Contains("CAST(4294967295 AS bigint)", StringComparison.Ordinal)
            && gen.Script.Contains("CAST(9223372036854775807 AS bigint)", StringComparison.Ordinal)
            && gen.Script.Contains("AS real)", StringComparison.Ordinal)
            && gen.Script.Contains("AS float)", StringComparison.Ordinal)
            && gen.Script.Contains("CAST(0.0000000123 AS decimal(10, 10))", StringComparison.Ordinal)
            && gen.Script.Contains("CAST(12345678901234567890.12345678 AS decimal(28, 8))", StringComparison.Ordinal)
            && gen.Script.Contains("CAST(12345678901234567890123456789012345678 AS decimal(38, 0))", StringComparison.Ordinal)
            && gen.Script.Contains("CAST(N'2026-12-05T14:30:00.1234567' AS datetime2(7))", StringComparison.Ordinal)
            && gen.Script.Contains("CAST(N'O''Brien' AS nvarchar(4000))", StringComparison.Ordinal)
            && gen.Script.Contains("CAST(N'vInt32' AS nvarchar(128))", StringComparison.Ordinal)
            && gen.Script.Contains("@object_name = NULL, @value_type = 'R';", StringComparison.Ordinal)
            && gen.Script.Contains("@object_name = N'Load.dtsx', @value_type = 'V';", StringComparison.Ordinal)
            && !gen.Script.Contains("nvarchar(max)", StringComparison.OrdinalIgnoreCase)
            && !Regex.IsMatch(gen.Script, @"EXEC\s+\[catalog\]\.[^\n]*CAST\(", RegexOptions.IgnoreCase),
            "sync generator emits DECLARE @v_N sql_variant before EXEC, dynamic decimal(p, s), nvarchar(4000), nvarchar(128) for 'R', and never nvarchar(max) or inline CAST in EXEC");

        check(gen.Script.Contains("-- TODO: supply sensitive value for vSecret", StringComparison.Ordinal)
            && !gen.Script.Contains("SUPER_SECRET_NEVER_PRINT", StringComparison.Ordinal),
            "sync generator emits -- TODO placeholder for sensitive variables and never writes plaintext secrets");

        // 5. Refusal edge cases: > 4000-char string, UInt64 > Int64.MaxValue, Decimal > 38 digits, unsupported types
        var refusedGen = SsisEnvSyncScriptGenerator.Generate(
        [
            new(SsisEnvSyncOpKind.CreateVariable, "F", EnvironmentName: "E", VariableName: "TooLong", DataType: "String", Value: new string('a', 4_001)),
            new(SsisEnvSyncOpKind.CreateVariable, "F", EnvironmentName: "E", VariableName: "TooBigU64", DataType: "UInt64", Value: "9223372036854775808"),
            new(SsisEnvSyncOpKind.CreateVariable, "F", EnvironmentName: "E", VariableName: "TooWideDec", DataType: "Decimal", Value: "123456789012345678901234567890123456789"),
            new(SsisEnvSyncOpKind.CreateVariable, "F", EnvironmentName: "E", VariableName: "BadU16", DataType: "UInt16", Value: "10"),
            new(SsisEnvSyncOpKind.CreateVariable, "F", EnvironmentName: "E", VariableName: "BadChar", DataType: "Char", Value: "A"),
        ]);
        check(refusedGen.OperationCount == 0
            && refusedGen.Refusals.Count == 5
            && refusedGen.Refusals[0].Code == "STRING_TOO_LONG"
            && refusedGen.Refusals[1].Code == "UINT64_OVERFLOW"
            && refusedGen.Refusals[2].Code == "DECIMAL_OVERFLOW"
            && refusedGen.Refusals[3].Code == "UNSUPPORTED_DATA_TYPE"
            && refusedGen.Refusals[4].Code == "UNSUPPORTED_DATA_TYPE",
            "sync generator explicitly refuses >4000-char strings, UInt64 > Int64.MaxValue, >38-digit decimals, UInt16, and Char");

        var create = new SsisEnvSyncOperation(SsisEnvSyncOpKind.CreateVariable, "F", EnvironmentName: "E",
            VariableName: "Timeout", DataType: "Int32", Value: "not an integer");
        var bind = new SsisEnvSyncOperation(SsisEnvSyncOpKind.BindParameterToEnvVar, "F", ObjectType: 30,
            ProjectName: "Etl", ObjectName: "Load.dtsx", ParameterName: "Timeout", ReferencedVariableName: "TIMEOUT");
        var refusedBindings = SsisEnvSyncScriptGenerator.Generate([
            create, bind, bind with { ObjectName = "Export.dtsx" },
            create with { VariableName = "NoDefault", DataType = "String", Value = null },
            create with { VariableName = "Empty", DataType = "String", Value = "" }
        ]);
        check(refusedBindings.OperationCount == 1 && refusedBindings.Refusals.Count == 4
            && refusedBindings.Refusals.Count(r => r.Code == "CREATE_REQUIRED") == 2
            && !refusedBindings.Script.Contains("set_object_parameter_value", StringComparison.Ordinal)
            && refusedBindings.Script.Contains("Load.dtsx", StringComparison.Ordinal)
            && refusedBindings.Script.Contains("Export.dtsx", StringComparison.Ordinal)
            && refusedBindings.Script.Contains("CAST(N'' AS nvarchar(4000))", StringComparison.Ordinal),
            "refused creates leave no executable bindings, name the skipped packages, and only an explicit empty String writes empty");
        var placeholderBind = SsisEnvSyncScriptGenerator.Generate([create with { Sensitive = true }, bind]);
        check(placeholderBind.SensitivePlaceholderCount == 1 && placeholderBind.Refusals.Single().Code == "CREATE_REQUIRED"
            && !placeholderBind.Script.Contains("set_object_parameter_value", StringComparison.Ordinal),
            "a commented write-only Create cannot leave an executable package binding");

        // Exactly 4000-char string succeeds!
        var exact4000 = SsisEnvSyncScriptGenerator.Generate(
        [
            new(SsisEnvSyncOpKind.CreateVariable, "F", EnvironmentName: "E", VariableName: "Exact4000", DataType: "String", Value: new string('x', 4_000)),
        ]);
        check(exact4000.Refusals.Count == 0 && exact4000.OperationCount == 1,
            "sync generator accepts exactly 4,000-character String values");

        // 5b. Comment breakout & CR/LF injection defense in sensitive placeholder blocks and identifiers
        var multiLineSensitive = SsisEnvSyncScriptGenerator.Generate(
        [
            new(SsisEnvSyncOpKind.CreateVariable, "Finance", EnvironmentName: "Prod", VariableName: "ApiSecret",
                DataType: "String", Sensitive: true, Value: "DO_NOT_LEAK",
                Description: "First line\nEXEC sp_executesql N'DROP TABLE x';\r\nEXEC xp_cmdshell 'whoami';"),
        ]);
        var bodyAfterHeader = multiLineSensitive.Script.Split("SET NOCOUNT ON;\n", 2)[1];
        var nonEmptyBodyLines = bodyAfterHeader.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        check(multiLineSensitive.Refusals.Count == 0
            && multiLineSensitive.SensitivePlaceholderCount == 1
            && nonEmptyBodyLines.Length == 3
            && nonEmptyBodyLines.All(line => line.StartsWith("-- ", StringComparison.Ordinal))
            && !multiLineSensitive.Script.Contains("DO_NOT_LEAK", StringComparison.Ordinal),
            "sensitive placeholder with multi-line Description never breaks out into an uncommented executable line");

        var crlfIdentGen = SsisEnvSyncScriptGenerator.Generate(
        [
            new(SsisEnvSyncOpKind.CreateVariable, "Fin\nEXEC p", EnvironmentName: "Prod", VariableName: "V1", DataType: "String", Sensitive: true),
            new(SsisEnvSyncOpKind.SetVariableValue, "Finance", EnvironmentName: "Prod\r\nEXEC p", VariableName: "V2", DataType: "String", Sensitive: true),
            new(SsisEnvSyncOpKind.SetParameterLiteral, "Finance", ProjectName: "Sales", ParameterName: "P1\nEXEC p", ObjectType: 20, DataType: "String", Sensitive: true),
        ]);
        check(crlfIdentGen.OperationCount == 0 && crlfIdentGen.Refusals.Count == 3,
            "sync generator rejects CR/LF characters in folder, environment, variable, project, and parameter identifiers");

        // 6. Backend service offline gates: Workspace Trust, SensitiveMethods, LaneOf
        using var sqlService = new SqlService(ResultStore.FromSystem(null, null), hooks: false, publish: null);
        check(sqlService.Sensitive("ssisStudio.envMatrix.applySync")
            && !sqlService.Sensitive("ssisStudio.envMatrix.load")
            && !sqlService.Sensitive("ssisStudio.envMatrix.generateSyncScript")
            && sqlService.LaneOf("ssisStudio.envMatrix.load") == RequestLane.SsisStudio
            && sqlService.LaneOf("ssisStudio.envMatrix.generateSyncScript") == RequestLane.SsisStudio
            && sqlService.LaneOf("ssisStudio.envMatrix.applySync") == RequestLane.SsisStudio,
            "SqlService registers envMatrix RPCs on SsisStudio lane with applySync in SensitiveMethods");

        var untrustedRefused = false;
        try
        {
            await sqlService.DispatchAsync("ssisStudio.envMatrix.applySync", JsonSerializer.SerializeToElement(
                new SsisStudioEnvApplySyncArgs(
                    ConnectionId: Guid.NewGuid().ToString("D"),
                    Trusted: false,
                    Operations: [new SsisStudioEnvSyncOperationDto("createEnvironment", "Finance", EnvironmentName: "Prod")]), json), json);
        }
        catch (RequestException ex) when (ex.Code == "SSIS_UNTRUSTED_WORKSPACE")
        {
            untrustedRefused = true;
        }
        check(untrustedRefused, "ssisStudio.envMatrix.applySync refuses untrusted workspace with SSIS_UNTRUSTED_WORKSPACE");

        var scriptRpc = (SsisStudioEnvSyncScriptResult)await sqlService.DispatchAsync("ssisStudio.envMatrix.generateSyncScript", JsonSerializer.SerializeToElement(
            new SsisStudioEnvSyncScriptArgs(
                Operations: [new SsisStudioEnvSyncOperationDto("createVariable", "Finance", EnvironmentName: "Prod", VariableName: "ApiSecret", DataType: "String", Sensitive: true, Value: "DO_NOT_LEAK_RPC")],
                CatalogDatabase: "SSISDB"), json), json);
        check(scriptRpc.SensitivePlaceholderCount == 1 && !scriptRpc.Script.Contains("DO_NOT_LEAK_RPC", StringComparison.Ordinal),
            "ssisStudio.envMatrix.generateSyncScript strips sensitive values and emits -- TODO placeholder");

        var maskedCreate = new SsisStudioEnvSyncOperationDto("createVariable", "Finance", EnvironmentName: "Dev",
            VariableName: "Region", DataType: "String", Sensitive: false, WriteOnly: true);
        var maskedUpdate = maskedCreate with { Kind = "setVariableValue", VariableName = "Shared" };
        var maskedScript = (SsisStudioEnvSyncScriptResult)await sqlService.DispatchAsync("ssisStudio.envMatrix.generateSyncScript",
            JsonSerializer.SerializeToElement(new SsisStudioEnvSyncScriptArgs([
                maskedCreate with { Value = "PRIVATE_DRAFT" },
                maskedCreate with { VariableName = "ApiKey", Sensitive = true, Value = "PRIVATE_SECRET" },
                maskedUpdate with { Value = "PRIVATE_SHARED" }
            ]), json), json);
        var commands = maskedScript.Script.Split('\n').Where(line => line.Contains("[create_environment_variable]", StringComparison.Ordinal)).ToArray();
        check(maskedScript.SensitivePlaceholderCount == 3 && maskedScript.Refusals.Count == 0
            && !JsonSerializer.Serialize(maskedScript, json).Contains("PRIVATE_", StringComparison.Ordinal)
            && maskedScript.Script.Contains("-- TODO: supply a public replacement value for Region", StringComparison.Ordinal)
            && maskedScript.Script.Contains("-- TODO: supply sensitive value for ApiKey", StringComparison.Ordinal)
            && maskedScript.Script.Contains("-- TODO: supply a public replacement value for Shared", StringComparison.Ordinal)
            && maskedScript.Script.Contains("-- EXEC [catalog].[set_environment_variable_value]", StringComparison.Ordinal)
            && commands.Length == 2 && commands.All(line => line.StartsWith("-- EXEC ", StringComparison.Ordinal))
            && commands[0].Contains("@sensitive = 0", StringComparison.Ordinal) && commands[1].Contains("@sensitive = 1", StringComparison.Ordinal),
            "write-only Create and Update scripts use commented public and sensitive placeholders with the proper catalog flags");

        // 7. Sensitive value redaction in TryFormatSqlVariantCast, ConvertToSqlVariant, and FormatApplySqlError (#1748)
        const string secretVal = "SUPER_SECRET_TOKEN_XYZ_987654321";
        var sensitiveCases = new (string Type, string BadValue)[]
        {
            ("String", secretVal + new string('z', 4_001)),
            ("Boolean", secretVal),
            ("Byte", secretVal),
            ("SByte", secretVal),
            ("Int16", secretVal),
            ("Int32", secretVal),
            ("Int64", secretVal),
            ("UInt32", secretVal),
            ("UInt64", secretVal),
            ("UInt64", "9999999999999999999"),
            ("Single", secretVal),
            ("Double", secretVal),
            ("Decimal", secretVal),
            ("Decimal", "9876543210987654321098765432109876543210"),
            ("DateTime", secretVal),
        };
        var leakedTypes = new List<string>();
        foreach (var (type, badValue) in sensitiveCases)
        {
            var ok = SsisEnvSyncScriptGenerator.TryFormatSqlVariantCast(type, badValue, out _, out _, out var errMsg, sensitive: true);
            if (ok || errMsg is null || errMsg.Contains(secretVal, StringComparison.Ordinal) || errMsg.Contains("9999999999999999999", StringComparison.Ordinal) || errMsg.Contains("98765432109876543210", StringComparison.Ordinal))
                leakedTypes.Add(type + ":" + errMsg);
        }
        check(leakedTypes.Count == 0,
            "TryFormatSqlVariantCast with sensitive=true never echoes secret values across all SSISDB types: " + string.Join(", ", leakedTypes));

        var convertLeaked = false;
        var convertCode = "";
        try { SsisEnvMatrixService.ConvertToSqlVariant("Int32", secretVal, "ApiSecret", 0, sensitive: true); }
        catch (RequestException ex)
        {
            convertCode = ex.Code;
            convertLeaked = ex.Message.Contains(secretVal, StringComparison.Ordinal);
        }
        check(convertCode == "INVALID_PARAMS" && !convertLeaked,
            "ConvertToSqlVariant(sensitive: true) throws INVALID_PARAMS without echoing the secret");

        var applyValidationLeaked = false;
        var applyValidationCode = "";
        var fakeHost = new FakeEnvMatrixHost();
        var envState = new SsisStudioWorkspaceState();
        var matrixService = new SsisEnvMatrixService(envState, fakeHost);
        try
        {
            await matrixService.ApplySyncAsync(new SsisStudioEnvApplySyncArgs(
                ConnectionId: Guid.NewGuid().ToString("D"),
                Trusted: true,
                Operations: [new SsisStudioEnvSyncOperationDto("createVariable", "Finance", EnvironmentName: "Prod", VariableName: "ApiSecret", DataType: "Int32", Sensitive: true, Value: secretVal)]),
                CancellationToken.None);
        }
        catch (RequestException ex)
        {
            applyValidationCode = ex.Code;
            applyValidationLeaked = ex.Message.Contains(secretVal, StringComparison.Ordinal);
        }
        check(applyValidationCode == "INVALID_PARAMS" && !applyValidationLeaked,
            "ApplySyncAsync validation redacts sensitive write-only values from INVALID_PARAMS errors");

        foreach (var op in new[] { maskedCreate, maskedCreate with { WriteOnly = false, Value = null }, maskedCreate with { Value = "" }, maskedCreate with { DataType = "Int32", Value = secretVal },
            maskedUpdate, maskedUpdate with { DataType = "Int32", Value = secretVal } })
        {
            var rejected = false;
            try
            {
                await matrixService.ApplySyncAsync(new SsisStudioEnvApplySyncArgs(Guid.NewGuid().ToString("D"), true, [op]), CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                rejected = !ex.Message.Contains(secretVal, StringComparison.Ordinal);
            }
            check(rejected, $"a public {op.Kind} requires a supplied, valid value and never echoes rejected input");
        }

        var emptySensitive = maskedCreate with { Sensitive = true, WriteOnly = false, Value = "" };
        var passedValidation = false;
        try
        {
            await new SsisEnvMatrixService(envState).ApplySyncAsync(
                new SsisStudioEnvApplySyncArgs(Guid.NewGuid().ToString("D"), true, [emptySensitive]), CancellationToken.None);
        }
        catch (RequestException ex) when (ex.Code == "NOT_SUPPORTED")
        {
            passedValidation = true; // Reached the absent host after validation.
        }
        check(passedValidation, "an explicit empty sensitive String remains valid for existing callers");

        // FormatApplySqlError uses SsisErrors.FromSql formatting and redacts Msg 245, exact, quoted, and truncated secrets.
        var catalog = Varia.Backend.Ssis.SsisCatalog.Current;
        var blockedSql = ConnectionFailureChecks.Sql(1222, 0, 16, "SQL1", "Lock request time out period exceeded.");
        var (blockedCode, blockedMsg) = SsisEnvMatrixService.FormatApplySqlError(catalog, blockedSql, null, "SSISDB", "Update variable F/E.V", sent: true, sensitive: false, []);
        check(blockedCode == "BLOCKED" && blockedMsg.Contains("Another session holds a lock in SSISDB", StringComparison.Ordinal),
            "FormatApplySqlError uses SsisErrors.FromSql message rather than raw SqlException.Message");

        var msg245 = ConnectionFailureChecks.Sql(245, 1, 16, "SQL1", $"Conversion failed when converting the nvarchar value '{secretVal}' to data type int.");
        var (m245Code, m245Msg) = SsisEnvMatrixService.FormatApplySqlError(catalog, msg245, null, "SSISDB", "Update variable F/E.Secret", sent: true, sensitive: true, [secretVal]);
        check(m245Code == "SQL_ERROR" && !m245Msg.Contains(secretVal, StringComparison.Ordinal) && !m245Msg.Contains("SUPER_SECRET", StringComparison.Ordinal),
            "FormatApplySqlError redacts Msg 245 sensitive conversion errors completely");

        var truncatedEchoSql = ConnectionFailureChecks.Sql(50000, 1, 16, "SQL1", $"Rejected value 'SUPER_SECRET_TOKEN...' and bare {secretVal} and 'O''Brien'.");
        var (_, truncatedMsg) = SsisEnvMatrixService.FormatApplySqlError(catalog, truncatedEchoSql, null, "SSISDB", "Update variable F/E.Secret", sent: true, sensitive: true, [secretVal, "O'Brien"]);
        check(!truncatedMsg.Contains("SUPER_SECRET", StringComparison.Ordinal) && !truncatedMsg.Contains("O''Brien", StringComparison.Ordinal) && !truncatedMsg.Contains("O'Brien", StringComparison.Ordinal),
            "FormatApplySqlError redacts exact, quote-escaped, bare, and truncated sensitive values in SQL errors");

        var msg2628 = ConnectionFailureChecks.Sql(2628, 1, 16, "SQL1", "String or binary data would be truncated in table 'SSISDB.internal.environment_variables', column 'value'. Truncated value: 'ab'.");
        var (m2628Code, m2628Msg) = SsisEnvMatrixService.FormatApplySqlError(catalog, msg2628, null, "SSISDB", "Update variable F/E.Secret", sent: true, sensitive: true, ["ab_secret_value"]);
        check(m2628Code == "SQL_ERROR" && !m2628Msg.Contains("'ab'", StringComparison.Ordinal) && !m2628Msg.Contains("Truncated value", StringComparison.Ordinal),
            "FormatApplySqlError completely redacts Msg 2628 truncation errors including 1-2 char secret prefixes");

        // 8. Cancellation in LoadAsync and ApplySyncAsync maps OperationCanceledException and cancelled SqlException to CANCELLED (#1748)
        using (var preCancelled = new CancellationTokenSource())
        {
            preCancelled.Cancel();
            var loadCancelledCode = "";
            try
            {
                await matrixService.LoadAsync(new SsisStudioEnvMatrixLoadArgs(
                    Guid.NewGuid().ToString("D"), "sess", "/tmp", "/tmp/p.dtproj", "p"), preCancelled.Token);
            }
            catch (RequestException ex) { loadCancelledCode = ex.Code; }

            var applyCancelledCode = "";
            try
            {
                await matrixService.ApplySyncAsync(new SsisStudioEnvApplySyncArgs(
                    Guid.NewGuid().ToString("D"), Trusted: true,
                    Operations: [new SsisStudioEnvSyncOperationDto("createEnvironment", "Finance", EnvironmentName: "Prod")]), preCancelled.Token);
            }
            catch (RequestException ex) { applyCancelledCode = ex.Code; }

            check(loadCancelledCode == "CANCELLED" && applyCancelledCode == "CANCELLED",
                $"pre-cancelled LoadAsync and ApplySyncAsync throw RequestException(CANCELLED) (load={loadCancelledCode}, apply={applyCancelledCode})");
        }

        CheckLocalSensitivity(check, matrixService);

        // Runtime cancellation during LoadAsync's OpenAsync (both OperationCanceledException and cancelled SqlException) must map to CANCELLED.
        var tempLoadDir = Path.Combine(Path.GetTempPath(), "varia-env-matrix-cancel-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempLoadDir);
        try
        {
            var dtprojPath = Path.Combine(tempLoadDir, "CancelProj.dtproj");
            File.WriteAllText(dtprojPath, """
                <?xml version="1.0" encoding="utf-8"?>
                <Project xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
                  <DeploymentModel>Project</DeploymentModel>
                  <Configurations><Configuration><Name>Development</Name><Options><TargetServerVersion>SQLServer2022</TargetServerVersion><ProtectionLevel>DontSaveSensitive</ProtectionLevel></Options></Configuration></Configurations>
                  <DeploymentModelSpecificContent><Manifest><SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="DontSaveSensitive"><SSIS:Properties><SSIS:Property SSIS:Name="Name">CancelProj</SSIS:Property></SSIS:Properties></SSIS:Project></Manifest></DeploymentModelSpecificContent>
                </Project>
                """);

            using (var loadSqlCts = new CancellationTokenSource())
            {
                fakeHost.OnOpenAsync = (_, _) =>
                {
                    loadSqlCts.Cancel();
                    throw ConnectionFailureChecks.Sql(0, 0, 11, "SQL1", "Operation cancelled by user.");
                };
                var loadSqlCancelCode = "";
                try
                {
                    await matrixService.LoadAsync(new SsisStudioEnvMatrixLoadArgs(
                        Guid.NewGuid().ToString("D"), "sess", tempLoadDir, dtprojPath, "CancelProj"), loadSqlCts.Token);
                }
                catch (RequestException ex) { loadSqlCancelCode = ex.Code; }
                check(loadSqlCancelCode == "CANCELLED",
                    $"LoadAsync maps cancelled SqlException during OpenAsync to CANCELLED (got={loadSqlCancelCode})");
            }

            using (var loadOceCts = new CancellationTokenSource())
            {
                fakeHost.OnOpenAsync = (_, tok) =>
                {
                    loadOceCts.Cancel();
                    throw new OperationCanceledException(tok);
                };
                var loadOceCancelCode = "";
                try
                {
                    await matrixService.LoadAsync(new SsisStudioEnvMatrixLoadArgs(
                        Guid.NewGuid().ToString("D"), "sess", tempLoadDir, dtprojPath, "CancelProj"), loadOceCts.Token);
                }
                catch (RequestException ex) { loadOceCancelCode = ex.Code; }
                check(loadOceCancelCode == "CANCELLED",
                    $"LoadAsync maps OperationCanceledException during OpenAsync to CANCELLED (got={loadOceCancelCode})");
            }
        }
        finally
        {
            try { Directory.Delete(tempLoadDir, recursive: true); }
            catch (IOException) { }
        }

        // Cancelled SqlException during OpenAsync in ApplySyncAsync must map to CANCELLED, not escape as raw SqlException (BACKEND_ERROR).
        using (var openCts = new CancellationTokenSource())
        {
            fakeHost.OnOpenAsync = (_, tok) =>
            {
                openCts.Cancel();
                throw ConnectionFailureChecks.Sql(0, 0, 11, "SQL1", "Operation cancelled by user.");
            };
            var cancelledSqlCode = "";
            try
            {
                await matrixService.ApplySyncAsync(new SsisStudioEnvApplySyncArgs(
                    Guid.NewGuid().ToString("D"), Trusted: true,
                    Operations: [new SsisStudioEnvSyncOperationDto("createEnvironment", "Finance", EnvironmentName: "Prod")]), openCts.Token);
            }
            catch (RequestException ex) { cancelledSqlCode = ex.Code; }
            check(cancelledSqlCode == "CANCELLED",
                $"ApplySyncAsync maps cancelled SqlException during OpenAsync to CANCELLED (got={cancelledSqlCode})");
        }

        // ApplySyncAsync cancelled while unpooled Open() is blocked must defer connection disposal via UnpooledConnectionLease (#1745).
        using (var entered = new ManualResetEventSlim())
        using (var release = new ManualResetEventSlim())
        using (var openCts = new CancellationTokenSource())
        {
            Microsoft.Data.SqlClient.SqlConnection? capturedConn = null;
            fakeHost.OnOpenAsync = (conn, tok) =>
            {
                capturedConn = conn;
                return ConnectionFailures.OpenUnpooledAsync(conn, tok, syncOpen: _ => { entered.Set(); release.Wait(15000); });
            };
            var applyTask = matrixService.ApplySyncAsync(new SsisStudioEnvApplySyncArgs(
                Guid.NewGuid().ToString("D"), Trusted: true,
                Operations: [new SsisStudioEnvSyncOperationDto("createEnvironment", "Finance", EnvironmentName: "Prod")]), openCts.Token);
            check(entered.Wait(15000), "ApplySyncAsync enters unpooled Open()");
            openCts.Cancel();
            var cancelledCode = "";
            try { await applyTask.WaitAsync(TimeSpan.FromSeconds(5)); }
            catch (RequestException ex) { cancelledCode = ex.Code; }
            var deferredBeforeRelease = capturedConn is not null && ConnectionFailures.HasPendingAbandonedOpen(capturedConn) && capturedConn.ConnectionString.Length > 0;
            release.Set();
            var disposedAfterRelease = capturedConn is not null && SpinWait.SpinUntil(() => capturedConn.ConnectionString.Length == 0 && !ConnectionFailures.HasPendingAbandonedOpen(capturedConn), 15000);
            check(cancelledCode == "CANCELLED" && deferredBeforeRelease && disposedAfterRelease,
                $"ApplySyncAsync maps abandoned unpooled open cancel to CANCELLED without concurrent DisposeAsync (code={cancelledCode}, deferred={deferredBeforeRelease}, disposed={disposedAfterRelease})");
        }
    }

    private sealed class FakeEnvMatrixHost : Varia.Backend.Ssis.ISsisHost
    {
        public Func<Microsoft.Data.SqlClient.SqlConnection, CancellationToken, Task>? OnOpenAsync { get; set; }

        public Varia.Backend.Explorer.ServerProfile Profile(string connectionId) =>
            Varia.Backend.Explorer.ServerProfile.Fallback("16.00.1000");

        public Microsoft.Data.SqlClient.SqlConnection SsisConnection(string connectionId, string catalogDatabase) =>
            new("Data Source=offline;Pooling=true");

        public Microsoft.Data.SqlClient.SqlConnection SsisServerConnection(string connectionId) =>
            new("Data Source=offline;Pooling=true");

        public Microsoft.Data.SqlClient.SqlConnection SsisActionConnection(string connectionId, string catalogDatabase) =>
            new("Data Source=offline;Pooling=false");

        public string Authentication(string connectionId) => "integrated";

        public Task OpenAsync(Microsoft.Data.SqlClient.SqlConnection connection, CancellationToken token) =>
            OnOpenAsync is not null ? OnOpenAsync(connection, token) : Task.CompletedTask;
    }
}
