using System.Diagnostics;
using System.Text.Json;
using Microsoft.Data.SqlClient;

var cases = new List<object>();
void Case(string name, bool passed, string? detail = null) => cases.Add(new { name, passed, detail });
static string Variable(string name) => Environment.GetEnvironmentVariable(name) ?? throw new InvalidOperationException($"{name} is not set.");

switch (args[0])
{
    case "arithmetic":
        double sum = 0.1 + 0.2;
        Case("0.1 + 0.2 is 0.3 as decimal", 0.1m + 0.2m == 0.3m);
        Case("0.1 + 0.2 is 0.3 as double", Math.Abs(sum - 0.3) < 1e-9, $"it is {sum:R}");
        break;
    case "databases":
        string first = await EditionAsync($"{Variable("VARIA_PROOF_FIRST_HOST")},{Variable("VARIA_PROOF_FIRST_PORT_1433")}", Variable("VARIA_PROOF_FIRST_USER"), Variable("VARIA_PROOF_FIRST_PASSWORD"));
        string second = await EditionAsync($"{Variable("VARIA_PROOF_SECOND_HOST")},{Variable("VARIA_PROOF_SECOND_PORT_1433")}", Variable("VARIA_PROOF_SECOND_USER"), Variable("VARIA_PROOF_SECOND_PASSWORD"));
        string marked = await EditionAsync(Variable("VARIA_TEST_SQL_SERVER"), Variable("VARIA_TEST_SQL_USER"), Variable("VARIA_TEST_SQL_PASSWORD"));
        string byName = await EditionFromInsideAsync(Variable("VARIA_PROOF_FIRST_CONTAINER"), "second");
        Case("the first container is a Developer edition", first.StartsWith("Developer", StringComparison.Ordinal), first);
        Case("the second container is an Express edition", second.StartsWith("Express", StringComparison.Ordinal), second);
        Case("VARIA_TEST_SQL_SERVER is the first container", marked == first, marked);
        Case("the first container reaches the second by its name", byName == second, byName);
        // On purpose: the log of the workflow then shows that run.mjs hides it.
        Console.WriteLine($"The password of this run is {Variable("VARIA_PROOF_FIRST_PASSWORD")}.");
        break;
    default:
        throw new ArgumentException($"Unknown part {args[0]}.");
}
await File.WriteAllTextAsync(Variable("VARIA_PROOF_CASES"), JsonSerializer.Serialize(cases));

static async Task<string> EditionAsync(string server, string user, string password)
{
    // The certificate is the container's own, and the container is on this computer.
    var builder = new SqlConnectionStringBuilder { DataSource = server, UserID = user, Password = password, TrustServerCertificate = true };
    await using var connection = new SqlConnection(builder.ConnectionString);
    await connection.OpenAsync();
    await using var command = new SqlCommand("SELECT CONVERT(nvarchar(128), SERVERPROPERTY('Edition'))", connection);
    return (string)(await command.ExecuteScalarAsync())!;
}

static async Task<string> EditionFromInsideAsync(string container, string server)
{
    // The password is read inside the container, where the variable has the same value for both.
    string query = "SET NOCOUNT ON; SELECT CONVERT(nvarchar(128), SERVERPROPERTY('Edition'))";
    string[] arguments = ["exec", container, "/bin/sh", "-c", $"/opt/mssql-tools18/bin/sqlcmd -C -S {server} -U sa -P \"$MSSQL_SA_PASSWORD\" -b -h -1 -W -Q \"{query}\""];
    using var process = Process.Start(new ProcessStartInfo("docker", arguments) { RedirectStandardOutput = true })!;
    string output = await process.StandardOutput.ReadToEndAsync();
    await process.WaitForExitAsync();
    return process.ExitCode == 0 ? output.Trim() : $"exit code {process.ExitCode}";
}
