using System.Data.Common;
using System.Diagnostics;
using System.Reflection;
using System.Runtime.Loader;
using System.Security.Cryptography;
using System.Text.Json;
using Varia.Proof.Contract;
using Varia.Proof.Extensions;

const string DriverPackage = "Microsoft.Data.SqlClient", DriverOfApp = "7.1.2", OlderDriver = "7.0.5";
const string AllRows = "1000 + 1 rows", NoRows = "0 + 0 rows", OtherRows = "500 + 1 rows";

string work = Directory.CreateTempSubdirectory("varia-shared-connection-").FullName;
string sources = Assembly.GetExecutingAssembly().GetCustomAttributes<AssemblyMetadataAttribute>().Single(item => item.Key == "Extensions").Value!;
List<object> cases = [];
try
{
    Task<string> restoreNew = Packages.RestoreAsync(Path.Combine(work, "packages"), [(DriverPackage, DriverOfApp)]), restoreOld = Packages.RestoreAsync(Path.Combine(work, "older-packages"), [(DriverPackage, OlderDriver)]);
    string packages = await restoreNew, older = await restoreOld;
    string connectorFolder = await CompileAsync("SqlServer", packages);
    // The Script brings no package. Its driver comes from the connector that it builds on.
    Task<string> compileScript = CompileAsync("Script", null, connectorFolder), compileOther = CompileAsync("OtherDriver", older);
    Extension connectorExtension = Load(connectorFolder), scriptExtension = Load(await compileScript, connectorExtension), otherExtension = Load(await compileOther);
    var connector = New<IConnector>(connectorExtension);
    var script = New<IScript>(scriptExtension);
    var other = New<IOther>(otherExtension);

    if (args[0] == "load") await LoadAsync();
    else if (args[0] == "transaction") await TransactionAsync();
    else throw new ArgumentException($"Unknown part {args[0]}.");
    await File.WriteAllTextAsync(Variable("VARIA_PROOF_CASES"), JsonSerializer.Serialize(cases));
    // An extension must be kept as long as its code may run.
    GC.KeepAlive((connectorExtension, scriptExtension, otherExtension));

    // Without a server, so GitHub runs it on Windows too.
    async Task LoadAsync()
    {
        await CaseAsync("the connector and the Script use one loaded copy of the driver", () => Task.FromResult(OneCopy()));
        await CaseAsync("a Script with a copy of its own cannot use the connection", async () =>
        {
            // Shows that two copies are noticed. The same source, compiled with the same package but without the connector.
            Extension apart = Load(await CompileAsync("Script", packages));
            var copy = New<IScript>(apart);
            Expect(copy.Driver != connector.Driver && copy.Driver.FullName == connector.Driver.FullName, "it has no copy of its own");
            await using DbConnection connection = connector.Create("Data Source=nowhere");
            try { await copy.RunAsync(connection, null!); }
            catch (InvalidCastException) { return "SqlConnection cannot be cast to SqlConnection, because the two come from different load contexts"; }
            throw new CaseFailed("the cast worked");
        });
        await CaseAsync("a third extension loads another version of the driver at the same time", async () =>
        {
            // Nothing listens there. An answer from the network layer means that the driver, and its native file, was loaded.
            const string nobody = "Data Source=tcp:127.0.0.1,1;User ID=nobody;Password=none;Connect Timeout=2;Encrypt=False";
            await FailsToConnectAsync(async () => { await using DbConnection connection = connector.Create(nobody); await connector.BeginAsync(connection); });
            await FailsToConnectAsync(() => other.ExecuteAsync(nobody, "SELECT 1"));
            return TwoVersions();
        });
    }

    async Task TransactionAsync()
    {
        // docs/testing.md: a server of one's own gets a scratch database only if its owner set this.
        if (Environment.GetEnvironmentVariable("VARIA_PROOF_BY_HAND") == "1" && Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SCRATCH") != "1")
            throw new InvalidOperationException("Set VARIA_TEST_SQL_SCRATCH=1 to allow a scratch database on the server.");
        // The name and the mark are those of the live checks (ScratchDatabase.cs), so they also sweep one that stayed behind.
        string database = $"VariaScratch_{DateTime.UtcNow:yyyyMMddHHmmss}_{RandomNumberGenerator.GetHexString(8, lowercase: true)}";
        string master = Connection("master"), scratch = Connection(database);
        await other.ExecuteAsync(master, $"CREATE DATABASE [{database}]");
        try
        {
            await other.ExecuteAsync(scratch, """
                EXEC sys.sp_addextendedproperty @name = N'varia.scratch', @value = N'1';
                CREATE TABLE dbo.Work (Id int IDENTITY(1, 1) NOT NULL PRIMARY KEY, Source nvarchar(10) NOT NULL, Name nvarchar(50) NOT NULL, Amount decimal(9, 2) NOT NULL, At datetime2(3) NOT NULL);
                CREATE TABLE dbo.Other (Id int IDENTITY(1, 1) NOT NULL PRIMARY KEY, Source nvarchar(10) NOT NULL);
                """);
            await using (DbConnection connection = connector.Create(scratch))
            {
                await connection.OpenAsync();
                Console.WriteLine($"SQL Server {connection.ServerVersion}, .NET {Environment.Version}");
            }
            await CaseAsync("a rollback by the connector removes the rows of the bulk copy and of the command", async () =>
            {
                Seen inside = await RunAsync(script, scratch, commit: false, sameSession: true);
                return $"{Same(AllRows, inside)} before the rollback, {Same(NoRows, await other.CountAsync(scratch, "dbo.Work"))} after it";
            });
            await CaseAsync("a commit by the connector keeps both", async () =>
            {
                Seen inside = await RunAsync(script, scratch, commit: true, sameSession: true);
                Seen after = await other.CountAsync(scratch, "dbo.Work");
                Expect(after.Session != inside.Session, "it was counted on the same connection");
                return $"{Same(AllRows, inside)} before the commit, {Same(AllRows, after)} after it";
            });
            await CaseAsync("a Script that quietly opens its own connection is noticed", async () =>
            {
                await other.ExecuteAsync(scratch, "TRUNCATE TABLE dbo.Work");
                string folder = await CompileAsync("OwnConnection", null, connectorFolder);
                await RunAsync(New<IScript>(Load(folder, connectorExtension)), scratch, commit: false, sameSession: false);
                return $"{Same(AllRows, await other.CountAsync(scratch, "dbo.Work"))} are still there after the rollback";
            });
            await CaseAsync("a third extension writes with another version of the driver while the transaction is open", async () =>
            {
                await other.ExecuteAsync(scratch, "TRUNCATE TABLE dbo.Work");
                Seen? written = null;
                await RunAsync(script, scratch, commit: false, sameSession: true, meanwhile: async () => written = await other.WriteAsync(scratch));
                Same(OtherRows, written!);
                return $"after the rollback {Same(NoRows, await other.CountAsync(scratch, "dbo.Work"))} of the Script and {Same(OtherRows, await other.CountAsync(scratch, "dbo.Other"))} of the third extension; {TwoVersions()}";
            });
            // Last, because by now both sides have used everything they need.
            await CaseAsync("the connector and the Script still use one loaded copy of the driver", () => Task.FromResult(OneCopy()));
        }
        finally
        {
            // The pools of both drivers still hold connections to it.
            await other.ExecuteAsync(master, $"ALTER DATABASE [{database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [{database}]");
        }
    }

    // The program sees only DbConnection and DbTransaction, as it would in Varia.
    async Task<Seen> RunAsync(IScript step, string text, bool commit, bool sameSession, Func<Task>? meanwhile = null)
    {
        await using DbConnection connection = connector.Create(text);
        DbTransaction transaction = await connector.BeginAsync(connection);
        await using DbCommand command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT CONVERT(int, @@SPID)";
        int session = (int)(await command.ExecuteScalarAsync())!;
        Task<Seen> run = step.RunAsync(connection, transaction);
        await Task.WhenAll(run, meanwhile?.Invoke() ?? Task.CompletedTask);
        Seen seen = await run;
        await connector.EndAsync(transaction, commit);
        Expect(seen.Session == session == sameSession, $"the Script worked in session {seen.Session}, and the transaction is in session {session}");
        return seen;
    }

    string OneCopy()
    {
        Expect(ReferenceEquals(connector.Driver, script.Driver), $"two copies: {About(connector.Driver, connectorExtension)} and {About(script.Driver, connectorExtension)}");
        Expect(AssemblyLoadContext.GetLoadContext(connector.Driver)!.Name == "SqlServer", "the driver is not that of the connector");
        Expect(scriptExtension.Loaded.Single() == scriptExtension.Assembly && scriptExtension.NativeFiles.Count == 0, "the Script loaded something of its own");
        return $"connector: {About(connector.Driver, connectorExtension)}; Script: {About(script.Driver, connectorExtension)}";
    }

    string TwoVersions()
    {
        Expect(connector.Driver != other.Driver, "both use one copy");
        string one = About(connector.Driver, connectorExtension), two = About(other.Driver, otherExtension);
        Expect(one.StartsWith($"{DriverOfApp} ") && two.StartsWith($"{OlderDriver} "), "not the versions that were asked for");
        // Off Windows the driver has no native file.
        string[] native = OperatingSystem.IsWindows() ? [Native(connectorExtension), Native(otherExtension)] : [];
        Expect(native.Length > 0 || connectorExtension.NativeFiles.Count + otherExtension.NativeFiles.Count == 0, "a native file was loaded, which was not expected on this system");
        return $"{one} and {two}, both as {Same(connector.Driver.GetName().ToString(), other.Driver.GetName())}; native files: {(native.Length == 0 ? "none" : string.Join(" and ", native))}";
    }
}
finally
{
    // Windows does not delete the files of code that is still loaded, so those stay behind in the temporary folder.
    foreach (string file in Directory.EnumerateFiles(work, "*", SearchOption.AllDirectories))
    {
        try { File.Delete(file); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
    }
    try { Directory.Delete(work, recursive: true); } catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
}

// --- The driver ---

static string About(Assembly driver, Extension from) =>
    $"{FileVersionInfo.GetVersionInfo(driver.Location).ProductVersion!.Split('+', '-')[0]} in the load context {AssemblyLoadContext.GetLoadContext(driver)!.Name} from {Path.GetRelativePath(from.Folder, driver.Location).Replace('\\', '/')}";

// Asks Windows, because it could have answered the second load with the file of the first: both have the same name.
static string Native(Extension extension)
{
    Expect(extension.NativeFiles is [_], $"native files of {extension.Name}: {string.Join(", ", extension.NativeFiles)}");
    using Process self = Process.GetCurrentProcess();
    ProcessModule? module = self.Modules.Cast<ProcessModule>().SingleOrDefault(module => string.Equals(module.FileName, extension.NativeFiles[0], StringComparison.OrdinalIgnoreCase));
    Expect(module is not null, $"Windows did not load {extension.NativeFiles[0]}");
    return $"{module!.ModuleName} {module.FileVersionInfo.FileVersion} of {extension.Name}";
}

static async Task FailsToConnectAsync(Func<Task> connect)
{
    try { await connect(); }
    catch (DbException error) when (error.GetType().Name == "SqlException") { return; }
    throw new CaseFailed("it connected");
}

static string Variable(string name) => Environment.GetEnvironmentVariable(name) ?? throw new InvalidOperationException($"{name} is not set.");

static string Connection(string database)
{
    // The certificate is the container's own, or that of a server on this computer.
    var text = new DbConnectionStringBuilder { ["Data Source"] = Variable("VARIA_TEST_SQL_SERVER"), ["Initial Catalog"] = database, ["TrustServerCertificate"] = true, ["Connect Timeout"] = 15 };
    if (Environment.GetEnvironmentVariable("VARIA_TEST_SQL_USER") is { Length: > 0 } user) { text["User ID"] = user; text["Password"] = Variable("VARIA_TEST_SQL_PASSWORD"); }
    else text["Integrated Security"] = true;
    return text.ConnectionString;
}

// --- Compiling and loading ---

async Task<string> CompileAsync(string name, string? packages, params string[] buildsOn)
{
    string[] files = name == "OwnConnection" ? ["Script", name] : [name];
    string output = Path.Combine(work, "compiled", $"{Guid.NewGuid():N}-{name}");
    CompileResult result = await Compiler.CompileAsync(new CompileRequest { Name = name, Sources = [.. files.Select(file => Path.Combine(sources, $"{file}.cs"))], Output = output, Packages = packages, BuildsOn = buildsOn, Shared = [typeof(IScript).Assembly.Location] });
    // A note would say that another version of a library is used than the package asks for.
    if (!result.Succeeded || result.Notes.Count > 0) throw new InvalidOperationException($"{name}: {string.Join("; ", [.. result.Errors, .. result.Notes])}");
    return output;
}

static Extension Load(string folder, params Extension[] buildsOn) => Extension.Load(folder, buildsOn, [typeof(IScript).Assembly]);

static T New<T>(Extension extension) => (T)Activator.CreateInstance(extension.Assembly.GetType($"Samples.{extension.Name}", throwOnError: true)!)!;

// --- Cases ---

async Task CaseAsync(string name, Func<Task<string>> run)
{
    bool passed = false;
    string detail;
    try { detail = await run(); passed = true; }
    catch (Exception error) { detail = error is CaseFailed ? error.Message : error.ToString(); }
    cases.Add(new { name, passed, detail });
}

static void Expect(bool right, string otherwise) { if (!right) throw new CaseFailed(otherwise); }

static string Same(string expected, object found) => found.ToString() == expected ? expected : throw new CaseFailed($"expected \"{expected}\", found \"{found}\"");

internal sealed class CaseFailed(string message) : Exception(message);
