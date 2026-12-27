/// <summary>Where a target is and who signs in. Kind picks the class, so that S0-16 can add PostgreSQL.</summary>
record Server(string Kind, string Host, int Port, string User, string Password, string Database);

/// <summary>What a target can say about an old transaction. Only some can say Committed or RolledBack.</summary>
enum Sight { Active, Over, CannotSee, Committed, RolledBack }

/// <summary>What closing a marker found. Busy: the old attempt still holds it.</summary>
enum Marker { Closed, AlreadyThere, Busy }

/// <summary>Open: the transaction that the load began is still open, with nothing begun inside it.</summary>
record Inside(OldTransaction Old, bool StillOpen, int Extra);

/// <summary>One load in one transaction, used only by the worker.</summary>
interface ILoad : IAsyncDisposable
{
    /// <summary>Deletes the rows of this step, for a step that is designed to be repeated.</summary>
    Task ClearAsync();
    /// <summary>With triggers, the target has one that commits as soon as rows arrive.</summary>
    Task AddRowsAsync(int from, int count, bool triggers = false);
    Task MarkAsync();
    /// <summary>Runs SQL of your own. WithValue: it is sent with the step and the attempt as @step and @attempt. EndedIt: the target itself says that the SQL ended the transaction.</summary>
    Task<(string? Error, bool EndedIt)> RunAsync(string sql, bool withValue);
    Task<Inside> LookInsideAsync();
    /// <summary>Failed only if the target itself said no. A lost line and a timeout are NoAnswer.</summary>
    Task<(Outcome Outcome, string? Why)> CommitAsync();
}

/// <summary>Everything the proof needs from a kind of database. The coordinator, the faults and the checker know only this.</summary>
interface ITarget
{
    static ITarget Of(Server server) => server.Kind switch
    {
        "sqlserver" => new SqlServerTarget(server),
        _ => throw new ArgumentException($"No target of the kind {server.Kind}.")
    };

    Task<string> VersionAsync();
    Task<ILoad> BeginAsync(string step, string attempt);

    /// <summary>With the login of the step, which may not have the right to see it.</summary>
    Task<Sight> LookAsync(OldTransaction old);
    /// <summary>The committed rows of a step, as a person or a check of your own would count them.</summary>
    Task<int> CountAsync(string step);
    Task<Marker> CloseMarkerAsync(string attempt);

    /// <summary>For the administrator of the proof: a new database, and one login that sees old transactions and one that does not.</summary>
    Task<(Server Sees, Server Blind)> SetUpAsync();
    /// <summary>For the checker: the committed rows of each attempt, once no connection of the step is left.</summary>
    Task<Dictionary<string, int>> TruthAsync(string step);
}
