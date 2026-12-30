using System.Text.Json;
using Varia.Backend.Protocol;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;

namespace Varia.Backend.Tests;

/// <summary>
/// A file that is encrypted as a whole and cannot be decrypted reads as an empty document, so no save may write that document back.
/// Every refused save must leave each file of the project byte for byte as it was. Runs with <see cref="SsisExpressionChecks"/>.
/// </summary>
internal static class SsisUnreadableFileChecks
{
    private const string Cipher = "U1lOVEhFVElDX0RQQVBJX0JMT0I=";
    private const string DtsNs = "xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"";
    private const string SsisNs = "xmlns:SSIS=\"www.microsoft.com/SqlServer/SSIS\"";
    private const string UserKeyParams = $"<?xml version=\"1.0\"?>\r\n<SSIS:Parameters {SsisNs} SSIS:Encrypted=\"1\">{Cipher}</SSIS:Parameters>";
    private const string PasswordParams = $"<?xml version=\"1.0\"?>\r\n<SSIS:Parameters {SsisNs} SSIS:Salt=\"c2FsdA==\" SSIS:IV=\"aXY=\">{Cipher}</SSIS:Parameters>";
    private const string UnmarkedParams = $"<?xml version=\"1.0\"?>\r\n<SSIS:Parameters {SsisNs}>{Cipher}</SSIS:Parameters>";
    private const string NestedParams = $"<?xml version=\"1.0\"?>\r\n<SSIS:Parameters {SsisNs}><EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>{Cipher}</CipherValue></CipherData></EncryptedData></SSIS:Parameters>";

    private static string EncryptedPackage(string level) => $"<?xml version=\"1.0\"?>\r\n<DTS:Executable {DtsNs}{level} Encrypted=\"1\">{Cipher}</DTS:Executable>";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        await CheckProjectParamsAsync(check, json);
        await CheckPackagesAsync(check, json);
        await CheckConnectionManagersAsync(check, json);
        await CheckProjectFileAsync(check, json);
        await CheckReadableFilesStillSaveAsync(check, json);
    }

    private static async Task CheckProjectParamsAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        foreach (var (level, xml, what) in new[]
        {
            ("EncryptAllWithUserKey", UserKeyParams, "a user key"),
            ("EncryptSensitiveWithUserKey", UserKeyParams, "a user key, in a project that encrypts only sensitive values"),
            ("DontSaveSensitive", UserKeyParams, "a user key, in a project without encryption"),
            ("DontSaveSensitive", PasswordParams, "a password, in a project without one"),
            ("EncryptAllWithUserKey", UnmarkedParams, "no mark on its root"),
            ("EncryptAllWithUserKey", NestedParams, "an EncryptedData element"),
        })
        {
            using var project = await TestProject.CreateAsync(json, level);
            project.Write("Project.params", xml);

            var read = await project.Send<SsisStudioProjectParamsResult>("ssisStudio.getProjectParams", new SsisStudioGetProjectParamsArgs(
                project.Session, project.Root, project.ProjectPath, project.Key));
            check(read is { Unreadable: true, Locked: false, Parameters.Count: 0 }, $"getProjectParams says that Project.params encrypted with {what} cannot be read");

            await project.CheckRefusedAsync(check, "ssisStudio.saveProjectParams", project.SaveParams(null), "Project.params", $"saveProjectParams over Project.params encrypted with {what}");
        }

        using (var project = await TestProject.CreateAsync(json, "EncryptAllWithUserKey"))
        {
            project.Write("Project.params", UserKeyParams);
            await project.CheckRefusedAsync(check, "ssisStudio.saveProjectParams", project.SaveParams("DontSaveSensitive"), "Project.params", "saveProjectParams with another protection level");
            await project.CheckRefusedAsync(check, "ssisStudio.saveProjectProperties", project.ChangeLevel("DontSaveSensitive"), "Project.params", "a protection level change to DontSaveSensitive");
            await project.CheckRefusedAsync(check, "ssisStudio.saveProjectProperties", project.ChangeLevel("EncryptAllWithPassword", "Unreadable#2026"), "Project.params", "a protection level change to a password");
        }

        using (var project = await TestProject.CreateAsync(json, "EncryptAllWithPassword", "Unreadable#2026"))
        {
            project.Write("Project.params", UserKeyParams);
            await project.CheckRefusedAsync(check, "ssisStudio.saveProjectParams", project.SaveParams(null), "Project.params", "saveProjectParams in an unlocked password project");
            var warnings = new List<string>();
            var local = new SsisEnvMatrixService(new SsisStudioWorkspaceState()).ReadLocalParameters(
                new SsisProject { Name = "P", ProtectionLevel = SsisProtectionLevel.EncryptAllWithPassword }, SsisPathGuard.CanonicalizeRoot(project.ProjectDir), true, "Unreadable#2026", false, false, warnings, CancellationToken.None);
            check(local is { Unreadable: true, Shown.Count: 0 } && warnings.Count == 1, "the Environment Matrix says once that Project.params encrypted with a user key cannot be read in an unlocked password project");
            await project.CheckRefusedAsync(check, "ssisStudio.saveProjectProperties", project.ChangeLevel("EncryptAllWithPassword", "Rotated#2026"), "Project.params", "a password change");
        }
    }

    private static async Task CheckPackagesAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        foreach (var level in new[] { " DTS:ProtectionLevel=\"4\"", " DTS:ProtectionLevel=\"0\"", "" })
        {
            var what = level.Length == 0 ? "no protection level" : level.Trim();
            using var project = await TestProject.CreateAsync(json, "DontSaveSensitive");
            var properties = (await project.Send<SsisStudioGetPackagePropertiesResult>("ssisStudio.getPackageProperties", new SsisStudioGetPackagePropertiesArgs(project.ProjectDir, "Package.dtsx"))).Properties;
            project.Write("Package.dtsx", EncryptedPackage(level));

            await project.CheckRefusedAsync(check, "ssisStudio.savePackageVariables", new SsisStudioSavePackageVariablesArgs(
                project.Session, project.ProjectDir, "Package.dtsx", null, null, [new(null, "Package", "User", "Added", 8, "x", false, false, false, false, false, "")]), "Package.dtsx", $"savePackageVariables over an encrypted package with {what}");
            await project.CheckRefusedAsync(check, "ssisStudio.savePackageProperties", new SsisStudioSavePackagePropertiesArgs(
                project.ProjectDir, "Package.dtsx", properties), "Package.dtsx", $"savePackageProperties over an encrypted package with {what}");
            await project.CheckRefusedAsync(check, "ssisStudio.savePackageGraph", new SsisStudioSavePackageGraphArgs(
                project.ProjectDir, "Package.dtsx", [], [], []), "Package.dtsx", $"savePackageGraph over an encrypted package with {what}");
            await project.CheckRefusedAsync(check, "ssisStudio.saveConnection", project.SaveConnection("package", "Added", packagePath: "Package.dtsx"), "Package.dtsx", $"saveConnection into an encrypted package with {what}");
            await project.CheckRefusedAsync(check, "ssisStudio.renamePackage", new SsisStudioRenamePackageArgs(
                project.Session, project.Root, project.ProjectPath, project.Key, "Package.dtsx", "Renamed"), "", $"renamePackage of an encrypted package with {what}");
            await project.CheckRefusedAsync(check, "ssisStudio.applyPackageXml", new SsisStudioApplyPackageXmlArgs(
                project.ProjectDir, "Package.dtsx", PackageXml: $"<DTS:Executable {DtsNs} DTS:ObjectName=\"Plain\" DTS:ProtectionLevel=\"{(level.Contains('0') ? 0 : 1)}\"/>", AllowUserKeyForLocalHost: true), "", $"applyPackageXml in clear over an encrypted package with {what}");
            await project.CheckRefusedAsync(check, "ssisStudio.saveProjectProperties", project.ChangeLevel("ServerStorage"), "Package.dtsx", $"a protection level change over an encrypted package with {what}");
        }
    }

    private static async Task CheckConnectionManagersAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        using var project = await TestProject.CreateAsync(json, "DontSaveSensitive");
        await project.Send<SsisStudioSaveConnectionResult>("ssisStudio.saveConnection", project.SaveConnection("project", "Shared"));
        await project.Send<SsisStudioSaveConnectionResult>("ssisStudio.saveConnection", project.SaveConnection("project", "Other"));
        var encrypted = $"<?xml version=\"1.0\"?>\r\n<DTS:ConnectionManager {DtsNs} Encrypted=\"1\">{Cipher}</DTS:ConnectionManager>";
        project.Write("Shared.conmgr", encrypted);
        project.Write("Stray.conmgr", encrypted);

        await project.CheckRefusedAsync(check, "ssisStudio.saveConnection", project.SaveConnection("project", "Shared", originalPath: "Shared.conmgr"), "Shared.conmgr", "saveConnection over an encrypted connection manager");
        await project.CheckRefusedAsync(check, "ssisStudio.saveConnection", project.SaveConnection("project", "Stray"), "Stray.conmgr", "a new connection manager over an encrypted file of that name");
        await project.CheckRefusedAsync(check, "ssisStudio.saveProjectProperties", project.ChangeLevel("ServerStorage"), "Shared.conmgr", "a protection level change over an encrypted connection manager");

        var listed = await project.Send<SsisStudioListConnectionsResult>("ssisStudio.listConnections", new SsisStudioListConnectionsArgs(project.Session, project.Root, project.ProjectPath, project.Key));
        check(listed.Connections.Count == 2 && listed.Connections.Any(c => c is { Name: "Shared", RelativePath: "Shared.conmgr" }) && listed.Connections.Any(c => c.Name == "Other"),
            "listConnections names a connection manager that cannot be read by its file, and still lists the others");
    }

    private static async Task CheckProjectFileAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        using var project = await TestProject.CreateAsync(json, "DontSaveSensitive");
        var text = File.ReadAllText(project.ProjectPath);
        var from = text.IndexOf("<SSIS:Project ", StringComparison.Ordinal);
        const string end = "</SSIS:Project>";
        var to = text.IndexOf(end, StringComparison.Ordinal) + end.Length;
        File.WriteAllText(project.ProjectPath, $"{text[..from]}<SSIS:Project {SsisNs} SSIS:ProtectionLevel=\"EncryptAllWithUserKey\" SSIS:Encrypted=\"1\">{Cipher}{end}{text[to..]}");
        await project.CheckRefusedAsync(check, "ssisStudio.saveProjectProperties", project.ChangeLevel("DontSaveSensitive"), "project file", "a protection level change over an encrypted project file");
        await project.CheckRefusedAsync(check, "ssisStudio.saveProjectParams", project.SaveParams("DontSaveSensitive"), "project file", "saveProjectParams with another protection level over an encrypted project file");
    }

    private static async Task CheckReadableFilesStillSaveAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        foreach (var (level, password) in new[] { ("DontSaveSensitive", null), ("EncryptSensitiveWithUserKey", null), ("EncryptAllWithUserKey", null), ("EncryptSensitiveWithPassword", "Readable#2026"), ("EncryptAllWithPassword", "Readable#2026") })
        {
            using var project = await TestProject.CreateAsync(json, level, password);
            await project.Send<SsisStudioProjectParamsResult>("ssisStudio.saveProjectParams", project.SaveParams(null));
            var read = await project.Send<SsisStudioProjectParamsResult>("ssisStudio.getProjectParams", new SsisStudioGetProjectParamsArgs(project.Session, project.Root, project.ProjectPath, project.Key));
            check(read is { Unreadable: false, Parameters: [{ Name: "Added", Value: "x" }] }, $"A readable Project.params of a {level} project saves and reads back");
            await project.Send<SsisStudioProjectParamsResult>("ssisStudio.saveProjectParams", project.SaveParams(null));
        }
    }

    private sealed class TestProject : IDisposable
    {
        private readonly SsisStudioDispatcher dispatcher = new();
        private readonly JsonSerializerOptions json;

        private TestProject(JsonSerializerOptions json) => this.json = json;

        public string Root { get; } = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "varia-ssis-unreadable-" + Guid.NewGuid().ToString("N"))).FullName;
        public string ProjectPath { get; private set; } = "";
        public string ProjectDir => Path.GetDirectoryName(ProjectPath)!;
        public string Session { get; private set; } = "";
        public string Key { get; private set; } = "";

        public static async Task<TestProject> CreateAsync(JsonSerializerOptions json, string level, string? password = null)
        {
            var project = new TestProject(json);
            // Varia creates no user key project, so it is made of a clean one whose project file is then renamed to that level.
            var userKey = level.EndsWith("UserKey", StringComparison.Ordinal);
            var created = await project.Send<SsisStudioCreateProjectResult>("ssisStudio.createProject", new SsisStudioCreateProjectArgs(
                RootPath: project.Root, SolutionPath: null, SolutionName: "Unreadable", ProjectName: "Unreadable", DeploymentModel: "Project", TargetServerVersion: "SQLServer2022",
                ProtectionLevel: userKey ? "DontSaveSensitive" : level, CleanGitMode: true, Password: password));
            (project.ProjectPath, project.Session, project.Key) = (created.ProjectPath, created.SolutionSessionId, created.ProjectGuid);
            if (userKey) File.WriteAllText(project.ProjectPath, File.ReadAllText(project.ProjectPath).Replace("DontSaveSensitive", level, StringComparison.Ordinal));
            return project;
        }

        public void Write(string name, string xml) => File.WriteAllText(Path.Combine(ProjectDir, name), xml);

        public async Task<T> Send<T>(string method, object args) =>
            (T)await dispatcher.DispatchAsync(method, JsonSerializer.SerializeToElement(args, args.GetType(), json), json, CancellationToken.None);

        public SsisStudioSaveProjectParamsArgs SaveParams(string? level) =>
            new(Session, Root, ProjectPath, Key, level, [new(null, "Added", null, 18, false, false, "x", false, "")]);

        public SsisStudioSaveProjectPropertiesArgs ChangeLevel(string level, string? password = null) =>
            new(Session, Root, ProjectPath, Key, ProtectionLevel: level, CascadeProtectionLevel: true, Password: password);

        public SsisStudioSaveConnectionArgs SaveConnection(string scope, string name, string? packagePath = null, string? originalPath = null) =>
            new(Session, Root, ProjectPath, Key, scope, name, "OLEDB", false, false, "Data Source=example;", [], PackageRelativePath: packagePath, OriginalRelativePath: originalPath);

        /// <summary><paramref name="names"/> is what the message must name, or empty where an older refusal has its own text.</summary>
        public async Task CheckRefusedAsync(Action<bool, string> check, string method, object args, string names, string what)
        {
            var before = Snapshot();
            var refusal = "it was saved";
            var refused = false;
            try
            {
                await Send<object>(method, args);
            }
            catch (Exception error) when (error is RequestException or SsisCoreException)
            {
                var code = error is RequestException request ? request.Code : ((SsisCoreException)error).Code;
                refusal = $"{code}: {error.Message}";
                refused = code == SsisCryptoErrorCodes.UnsupportedProtectionLevel && error.Message.Contains(names, StringComparison.Ordinal);
            }
            check(refused, $"{what} is refused ({refusal})");
            var after = Snapshot();
            check(before.Count == after.Count && before.All(file => after.TryGetValue(file.Key, out var bytes) && bytes.AsSpan().SequenceEqual(file.Value)),
                $"{what} leaves every file byte for byte as it was");
        }

        private Dictionary<string, byte[]> Snapshot() =>
            Directory.EnumerateFiles(Root, "*", SearchOption.AllDirectories).ToDictionary(path => path, File.ReadAllBytes);

        public void Dispose()
        {
            dispatcher.Dispose();
            Directory.Delete(Root, recursive: true);
        }
    }
}
