// Makes a scratch database with tables to pick from, and drops it again. Uses the VARIA_TEST_SQL_* variables.
//   dotnet Scratch.dll make <number of extra tables>     prints the name of the database
//   dotnet Scratch.dll drop <database>
//   dotnet Scratch.dll sql <database>                    runs the SQL from standard input and prints the first column
//   dotnet Scratch.dll run <database>                    runs the SQL from standard input with @rows from VARIA_PANEL_ROWS,
//                                                        and prints the rows of dbo.Orders as JSON
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Microsoft.Data.SqlClient;

string Text(string database) => new SqlConnectionStringBuilder
{
    DataSource = Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SERVER") ?? throw new InvalidOperationException("Set VARIA_TEST_SQL_SERVER."),
    InitialCatalog = database, TrustServerCertificate = true, Pooling = false, ConnectTimeout = 15,
    IntegratedSecurity = Environment.GetEnvironmentVariable("VARIA_TEST_SQL_USER") is null or "",
    UserID = Environment.GetEnvironmentVariable("VARIA_TEST_SQL_USER") ?? "", Password = Environment.GetEnvironmentVariable("VARIA_TEST_SQL_PASSWORD") ?? ""
}.ConnectionString;
async Task<string> Run(string database, string sql, params (string Name, object Value)[] values)
{
    await using var connection = new SqlConnection(Text(database));
    await connection.OpenAsync();
    await using var command = new SqlCommand(sql, connection) { CommandTimeout = 120 };
    foreach (var (name, value) in values) command.Parameters.AddWithValue(name, value);
    // A result FOR JSON comes in pieces.
    var text = "";
    await using var reader = await command.ExecuteReaderAsync();
    while (await reader.ReadAsync()) text += reader.GetValue(0);
    return text;
}
Task Drop(string name) => Run("master", $"IF DB_ID(N'{name}') IS NOT NULL BEGIN ALTER DATABASE [{name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [{name}]; END");

if (args[0] == "make")
{
    // The name, the mark and the age limit are those of the live checks (ScratchDatabase.cs), so they also sweep one that stayed behind.
    var name = $"VariaScratch_{DateTime.UtcNow:yyyyMMddHHmmss}_{RandomNumberGenerator.GetHexString(8, lowercase: true)}";
    await Run("master", $"CREATE DATABASE [{name}]; ALTER DATABASE [{name}] SET RECOVERY SIMPLE;");
    try
    {
        await Run(name, """
            EXEC sys.sp_addextendedproperty @name = N'varia.scratch', @value = N'1';
            CREATE TABLE dbo.[Ordrelinjer på Øya, 2026] (OrderNo nvarchar(20) NOT NULL, [Line no.] int NOT NULL, Amount decimal(12, 2) NULL);
            """);
        using var table = new StreamReader(typeof(Program).Assembly.GetManifestResourceStream("make-table.sql")!);
        await Run(name, await table.ReadToEndAsync());
        if (args.Length > 1) await Run(name, "SET NOCOUNT ON; DECLARE @n int = 1, @sql nvarchar(200); WHILE @n <= @count BEGIN SET @sql = CONCAT(N'CREATE TABLE dbo.Extra_', FORMAT(@n, '00000'), N' (Id int NOT NULL);'); EXEC (@sql); SET @n += 1; END", ("@count", int.Parse(args[1])));
    }
    catch { await Drop(name); throw; }
    Console.WriteLine(name);
}
else if (!Regex.IsMatch(args[1], "^VariaScratch_[0-9]{14}_[0-9a-f]{8}$")) throw new InvalidOperationException("That is not a scratch database of this proof.");
else if (args[0] == "drop") await Drop(args[1]);
else if (args[0] == "sql") Console.WriteLine(await Run(args[1], await new StreamReader(Console.OpenStandardInput()).ReadToEndAsync()));
else if (args[0] == "run")
{
    await Run(args[1], await new StreamReader(Console.OpenStandardInput()).ReadToEndAsync(), ("@rows", Environment.GetEnvironmentVariable("VARIA_PANEL_ROWS") ?? "[]"));
    Console.WriteLine(await Run(args[1], "SELECT OrderNo, CustomerId, Amount, Region FROM dbo.Orders ORDER BY OrderNo FOR JSON PATH, INCLUDE_NULL_VALUES;"));
}
