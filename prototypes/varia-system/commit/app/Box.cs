using System.Diagnostics;

/// <summary>One container of proof.json, as run.mjs describes it in the environment.</summary>
sealed class Box(string name)
{
    private string Variable(string what) => $"VARIA_PROOF_{name.ToUpperInvariant().Replace('-', '_')}_{what}";
    private string Value(string what) => Proof.Variable(Variable(what));
    private string Container => Value("CONTAINER");

    /// <summary>Its name, by which the other containers reach it.</summary>
    public string Name => name;
    public string Password => Value("PASSWORD");
    public bool Postgres => Environment.GetEnvironmentVariable(Variable("PORT_5432")) is not null;
    public int Port(int inside) => int.Parse(Value($"PORT_{inside}"));
    public Server Server(int port, string database) => new(Postgres ? "postgres" : "sqlserver", Value("HOST"), Port(port), Value("USER"), Password, database);

    /// <summary>Everything in it ends at once, as if its power had gone.</summary>
    public Task KillAsync() => DockerAsync("kill", Container);
    /// <summary>Its port outside stays the same.</summary>
    public Task StartAsync() => DockerAsync("start", Container);
    /// <summary>Stops every process in it for a while, with its connections still open.</summary>
    public Task PauseAsync() => DockerAsync("pause", Container);
    public Task GoOnAsync() => DockerAsync("unpause", Container);
    /// <summary>Runs a script in it, as the user of PostgreSQL.</summary>
    public Task ShellAsync(string script) => DockerAsync("exec", "--user", "postgres", Container, "sh", "-ec", script);

    private static async Task DockerAsync(params string[] arguments)
    {
        using var docker = Process.Start(new ProcessStartInfo("docker", arguments) { RedirectStandardOutput = true })!;
        string said = await docker.StandardOutput.ReadToEndAsync();
        await docker.WaitForExitAsync();
        if (docker.ExitCode != 0) throw new InvalidOperationException($"docker {arguments[0]} ended with {docker.ExitCode}. {said}");
    }
}
