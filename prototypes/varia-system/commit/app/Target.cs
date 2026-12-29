/// <summary>Where a target is and who signs in. Kind picks the class.</summary>
record Server(string Kind, string Host, int Port, string User, string Password, string Database);

/// <summary>What a target can say about an old transaction. Only some can say Committed or RolledBack.</summary>
enum Sight { Active, Over, CannotSee, Committed, RolledBack }

/// <summary>What closing a marker found. Busy: the old attempt still holds it.</summary>
enum Marker { Closed, AlreadyThere, Busy }

/// <summary>Open: the transaction that the load began is still open, with nothing begun inside it. Failed: it is open, but an error in it means that
/// only a rollback is left.</summary>
record Inside(OldTransaction Old, bool StillOpen, int Extra, bool Failed = false);

/// <summary>One load in one transaction, used only by the worker.</summary>
interface ILoad : IAsyncDisposable
{
    /// <summary>Deletes the rows of this step, for a step that is designed to be repeated. Alone: it first waits until no other attempt of the step has
    /// a transaction that did the same.</summary>
    Task ClearAsync(bool alone);
    /// <summary>With a trigger, the rows go to a table whose trigger does what the word says.</summary>
    Task AddRowsAsync(int from, int count, string? trigger = null, bool badRow = false);
    Task MarkAsync();
    /// <summary>Runs SQL of your own. WithValue: it is sent with the step and the attempt as @step and @attempt. EndedIt: the target itself says that the SQL ended the transaction.</summary>
    Task<(string? Error, bool EndedIt)> RunAsync(string sql, bool withValue);
    Task<Inside> LookInsideAsync();
    /// <summary>Why permission has to come before the first row, or before the SQL if there is any: the target may commit by itself, or nobody can
    /// tell. Null if it cannot.</summary>
    Task<string?> WhyAskFirstAsync(string? trigger, bool replaces, string? sql);
    /// <summary>After an error: rolls back what is still open, and then says if the transaction had been committed before. True also if the
    /// target answers but cannot tell. Null if it does not answer. Only for a load that was begun with knowsItsEnd.</summary>
    Task<bool?> WasCommittedAsync();
    /// <summary>Failed only if the target itself said no. A lost line and a timeout are NoAnswer.</summary>
    Task<(Outcome Outcome, string? Why)> CommitAsync();
}

/// <summary>Everything the proof needs from a kind of database. The coordinator, the faults and the checker know only this.</summary>
interface ITarget
{
    static ITarget Of(Server server) => server.Kind switch
    {
        "sqlserver" => new SqlServerTarget(server),
        "postgres" => new PostgresTarget(server),
        _ => throw new ArgumentException($"No target of the kind {server.Kind}.")
    };

    Task<string> VersionAsync();
    /// <summary>Why SQL of your own can act before the commit, or null if the target can read it and every statement is plain. A target that
    /// cannot read SQL says so for all of it.</summary>
    string? WhyMarked(string sql);
    /// <summary>It calls a procedure or catches errors, so nobody can tell from its error what it did before.</summary>
    bool HidesWhatItDid(string sql);
    /// <summary>Only the measurement leaves out what tells afterwards how the transaction ended.</summary>
    Task<ILoad> BeginAsync(string step, string attempt, bool knowsItsEnd = true);

    /// <summary>With the login of the step, which may not have the right to see it. It is active for as long as its connection is there too, if the
    /// old transaction says so.</summary>
    Task<Sight> LookAsync(OldTransaction old);
    /// <summary>The same with the number alone, as somebody would ask who forgets that another server may answer. Only a test does this.</summary>
    Task<Sight> LookAtNumberAsync(string number);
    /// <summary>What tells that the target is not as it was when the old transaction ran: another server, or one that went back to an earlier time. Empty
    /// if nothing does. The login of the step can read it.</summary>
    Task<string[]> WhatChangedAsync(OldTransaction old);
    /// <summary>False while the target waits with each commit for a copy, and that copy does not yet have everything that is committed now. A commit whose connection was
    /// ended while it waited looks committed all the same.</summary>
    Task<bool> CopyHasItAsync();
    /// <summary>The committed rows of a step, as a person or a check of your own would count them.</summary>
    Task<int> CountAsync(string step);
    Task<Marker> CloseMarkerAsync(string attempt);

    /// <summary>For the administrator of the proof: a new database, and one login that sees old transactions and one that does not.
    /// NamesEnd: two databases of one server need logins of their own.</summary>
    Task<(Server Sees, Server Blind)> SetUpAsync(string namesEnd = "");
    /// <summary>For the checker: the committed rows of each attempt, once no connection of the step is left. Without a step: of every step, as they are.</summary>
    Task<Dictionary<string, int>> TruthAsync(string? step);
}
