namespace Varia.Backend.Search;

/// <summary>What a scan of a script found it may have changed (<see cref="TsqlChanges.Scan"/>).</summary>
/// <param name="Changes">The script may have changed objects at all.</param>
/// <param name="Databases">The databases it may have changed objects in, by name as the script spelled them (each spelling once: a case-sensitive server may hold both).</param>
/// <param name="Server">It may have changed the server's own objects or Agent's (server-level DDL, database DDL, an Agent procedure).</param>
/// <param name="Unread">Too long to scan: nothing but <paramref name="Changes"/> is known.</param>
/// <param name="FromStart">It may have changed objects in the database it began in while that was unknown (no start database was given).</param>
/// <param name="Ended">The database the scan followed it to by its last <c>USE</c> (the start database when it has none).</param>
/// <param name="Everywhere">It may have changed a database it names in no way the scan can read (<c>RESTORE DATABASE @name</c>,
/// <c>sp_attach_db</c>): every database is marked.</param>
internal sealed record ScriptChanges(bool Changes, IReadOnlyCollection<string> Databases, bool Server, bool Unread, bool FromStart, string? Ended, bool Everywhere = false);

/// <summary>What a script marks stale (<see cref="TsqlChanges.Marks"/>): databases by name (null: the server's own objects), and
/// every database the index holds or listed when <paramref name="Everywhere"/>.</summary>
internal sealed record ScriptMarks(IReadOnlyList<string?> Databases, bool Everywhere);

/// <summary>
/// Whether a T-SQL script a query tab ran may have changed what the Search Objects index lists, and where (docs/object-search.md,
/// Freshness). It may change objects when a word outside strings, quoted and bracketed identifiers and comments is one of a statement
/// that creates, alters, drops or renames an object, grants or takes away what a login may see, runs other text (EXEC, a bare sp_ or
/// xp_ call), or ends a transaction (COMMIT, ROLLBACK: DDL earlier in the transaction becomes visible, or goes). SELECT … INTO a
/// permanent table counts; INSERT INTO, MERGE INTO, OUTPUT INTO and INTO a #temp table or @variable do not.
/// Where: each change marks the database current at that point (the start database, then each <c>USE</c>'s), or every database
/// the script has been in where the scan may not follow the session (control flow, a later batch than a <c>USE</c>, a loop or a
/// repeated batch); a three-part name
/// (<c>OtherDb.dbo.Obj</c>, <c>OtherDb..Obj</c>, never a four-part linked-server name) in a statement that changes objects, or one
/// that is itself a procedure call (<c>OtherDb.dbo.sp_rename</c>, <c>OtherDb.sys.sp_executesql</c>, whose text runs in OtherDb
/// whatever it says), marks its database; database DDL (<c>CREATE</c>, <c>ALTER</c>, <c>DROP</c>, <c>RESTORE DATABASE</c>) marks the
/// database it names and the server's own objects (so the next check lists the databases again); other server-level DDL (logins,
/// server roles and audits, endpoints, credentials, server triggers) and the procedures for linked servers, logins and Agent mark the
/// server's own objects (Agent's are read with them). Quoted names are names: <c>[My.Db]</c> is one part, with <c>]]</c> and
/// <c>""</c> undoubled. A <c>USE</c> alone marks nothing. Erring towards yes costs one fingerprint (a tenth of a second) at the next
/// search; a no that is wrong leaves the database until its age makes it due.
/// </summary>
internal static class TsqlChanges
{
    private static readonly HashSet<string> Words = new(StringComparer.OrdinalIgnoreCase)
    {
        "CREATE", "ALTER", "DROP", "EXEC", "EXECUTE", "GRANT", "REVOKE", "DENY", "COMMIT", "ROLLBACK", "ENABLE", "DISABLE", "RENAME", "RESTORE", "DBCC"
    };

    /// <summary>What follows CREATE, ALTER or DROP in DDL of the server's own objects (CREATE SERVER ROLE, ALTER SERVER AUDIT, …).</summary>
    private static readonly HashSet<string> ServerObjects = new(StringComparer.OrdinalIgnoreCase)
    {
        "LOGIN", "SERVER", "ENDPOINT", "CREDENTIAL", "AVAILABILITY", "CRYPTOGRAPHIC"
    };

    /// <summary>What follows CREATE DATABASE, ALTER DATABASE or DROP DATABASE in DDL of an object in the current database rather than
    /// of a database (DATABASE SCOPED CREDENTIAL, DATABASE AUDIT SPECIFICATION, DATABASE ENCRYPTION KEY).</summary>
    private static readonly Dictionary<string, string[]> InDatabase = new(StringComparer.OrdinalIgnoreCase)
    {
        ["SCOPED"] = ["CREDENTIAL", "CONFIGURATION"], ["AUDIT"] = ["SPECIFICATION"], ["ENCRYPTION"] = ["KEY"],
    };

    /// <summary>System procedures that attach a database under a name in a string the scan does not read: the database may be one
    /// listed under that name already (detached and attached again), so every database is marked.</summary>
    private static readonly HashSet<string> AttachProcedures = new(StringComparer.OrdinalIgnoreCase) { "sp_attach_db", "sp_attach_single_file_db" };

    /// <summary>System procedures that change the server's own objects (logins, server roles, linked servers, backup devices) or its
    /// databases (attach, detach, rename), and SQL Server Agent's (in msdb, read with the server's).</summary>
    private static readonly HashSet<string> ServerProcedures = new(StringComparer.OrdinalIgnoreCase)
    {
        "sp_addlinkedserver", "sp_dropserver", "sp_addserver", "sp_serveroption", "sp_setnetname", "sp_addlinkedsrvlogin", "sp_droplinkedsrvlogin",
        "sp_addremotelogin", "sp_dropremotelogin", "sp_addlogin", "sp_droplogin", "sp_grantlogin", "sp_revokelogin", "sp_denylogin", "sp_password",
        "sp_defaultdb", "sp_defaultlanguage", "sp_addsrvrolemember", "sp_dropsrvrolemember", "sp_addumpdevice", "sp_dropdevice",
        "sp_attach_db", "sp_attach_single_file_db", "sp_detach_db", "sp_renamedb",
        "sp_add_job", "sp_update_job", "sp_delete_job", "sp_add_jobstep", "sp_update_jobstep", "sp_delete_jobstep",
        "sp_add_jobschedule", "sp_update_jobschedule", "sp_delete_jobschedule", "sp_add_jobserver", "sp_delete_jobserver",
        "sp_add_schedule", "sp_update_schedule", "sp_delete_schedule", "sp_attach_schedule", "sp_detach_schedule",
        "sp_add_alert", "sp_update_alert", "sp_delete_alert", "sp_add_operator", "sp_update_operator", "sp_delete_operator",
        "sp_add_notification", "sp_update_notification", "sp_delete_notification", "sp_add_category", "sp_update_category", "sp_delete_category",
        "sp_add_proxy", "sp_update_proxy", "sp_delete_proxy", "sp_grant_proxy_to_subsystem", "sp_revoke_proxy_from_subsystem",
        "sp_grant_login_to_proxy", "sp_revoke_login_from_proxy",
    };

    /// <summary>The longest script scanned: a longer one is taken to change objects without being read.</summary>
    public const int MostChars = 1_000_000;

    /// <summary>The longest name a database can have: a longer part is not one.</summary>
    private const int NameChars = 128;

    public static bool MayChangeObjects(string sql) => Scan(sql, null).Changes;

    /// <summary>What a script that began in <paramref name="started"/> and ended in <paramref name="ended"/> marks stale (null in the
    /// list: the server's own objects), or null when it may have changed nothing.</summary>
    public static ScriptMarks? Marks(string sql, string? started, string? ended)
    {
        var changes = Scan(sql, started);
        if (!changes.Changes) return null;
        List<string?> marks = [.. changes.Databases];
        // Too long to scan: where it began and ended, and the server's own objects.
        if (changes.Unread)
        {
            if (started is { Length: > 0 }) marks.Add(started);
            marks.Add(null);
        }
        else if (changes.Server) marks.Add(null);
        // The session ended somewhere the scan did not follow it to (a batch stopped before a USE), or the script began somewhere
        // unknown: the database it ended in is marked too.
        if (ended is { Length: > 0 } && (changes.Unread || changes.FromStart || !string.Equals(ended, changes.Ended, StringComparison.OrdinalIgnoreCase)))
            marks.Add(ended);
        return new([.. marks.Distinct(StringComparer.Ordinal)], changes.Everywhere);
    }

    public static ScriptChanges Scan(string sql, string? started)
    {
        if (sql.Length > MostChars) return new(true, [], false, true, false, started);
        var scan = new Scanner(sql, started);
        scan.Run();
        return new(scan.Changes, scan.Databases, scan.Server, false, scan.FromStart, scan.Current, scan.Everywhere);
    }

    private enum Kind { End, Word, Quoted, Text, Number, Dot, Semicolon, Other }

    /// <summary>One token: a word (its text), a quoted or bracketed identifier (its name, undoubled), a string (its text when short,
    /// for sp_rename's object type), a number, a dot, a semicolon or another character.</summary>
    private readonly record struct Token(Kind Kind, string? Text = null, char Char = '\0', bool Go = false, bool Repeat = false)
    {
        public bool IsName => Kind is Kind.Word or Kind.Quoted;
        public bool Is(string word) => Kind == Kind.Word && string.Equals(Text, word, StringComparison.OrdinalIgnoreCase);
    }

    private sealed class Scanner(string sql, string? started)
    {
        private int at;
        private readonly List<Token> ahead = [];
        private readonly HashSet<string> databases = new(StringComparer.Ordinal);
        public bool Changes, Server, FromStart, Everywhere;
        // Every database the script has been in by its text: where it began (null: unknown), then each USE's, each once. While the
        // scan follows the session exactly (straight-line text), a change marks only the current one. Where it may not, a change
        // marks them all: after control flow (IF … USE A ELSE USE B, a USE that IF or GOTO skips), and in a later batch than a USE
        // (a USE that failed ends only its own batch, so the session may still be in any earlier one).
        private readonly List<string?> visited = [];
        private readonly HashSet<string> seen = new(StringComparer.Ordinal);
        // How many of visited a change has marked already (they stay marked, so each is added once).
        private int flushed;
        // The batch the scan is in (GO starts the next) and the batch of the last USE.
        private int batch, useBatch = -1;
        // IF, ELSE, WHILE, GOTO, RETURN or a BEGIN block has been read.
        private bool control;
        // A loop (WHILE, GOTO) or a repeated batch (GO 2): text after a change may run before it, so at the end every database the
        // script was in is marked once anything changed.
        private bool repeats;
        // No token of the lexer's yet on this line (GO counts only as a line's first word).
        private bool lineStart = true;
        public string? Current = started is { Length: > 0 } ? started : null;
        public IReadOnlyCollection<string> Databases => databases;

        private void Visit(string? database)
        {
            if (database is null ? visited.Count == 0 : seen.Add(database)) visited.Add(database);
        }

        public void Run()
        {
            // The statement may change objects (a change came since its start: a semicolon, GO or USE), so a three-part name in it
            // marks its database.
            var changing = false;
            var intoPending = false;
            // sp_rename in this statement: its 'DATABASE' object type renames a database, which is the server's.
            var renaming = false;
            // No name read yet in this batch: a batch that begins with a procedure's name runs it (an implicit EXEC).
            var batchStart = true;
            string? previous = null;
            Visit(Current);
            while (true)
            {
                var token = Take();
                if (token.Kind == Kind.End)
                {
                    if (Changes && repeats) Flush();
                    return;
                }
                if (token.Kind == Kind.Semicolon) { changing = false; intoPending = false; renaming = false; previous = null; continue; }
                if (!token.IsName)
                {
                    if (renaming && token.Kind == Kind.Text && string.Equals(token.Text, "DATABASE", StringComparison.OrdinalIgnoreCase)) Server = true;
                    intoPending = false;
                    previous = null;
                    continue;
                }
                var parts = Parts(token);
                var last = parts[^1];
                var single = parts.Count == 1;
                var word = single && token.Kind == Kind.Word ? token.Text! : null;
                if (token.Go && single)
                {
                    batch++;
                    if (token.Repeat) repeats = true;
                    changing = false; intoPending = false; renaming = false; batchStart = true; previous = null;
                    continue;
                }
                if (word is not null && word.Equals("USE", StringComparison.OrdinalIgnoreCase) && Use()) { changing = false; intoPending = false; renaming = false; previous = null; continue; }
                if (word is not null && (word.Equals("IF", StringComparison.OrdinalIgnoreCase) || word.Equals("ELSE", StringComparison.OrdinalIgnoreCase)
                    || word.Equals("WHILE", StringComparison.OrdinalIgnoreCase) || word.Equals("GOTO", StringComparison.OrdinalIgnoreCase) || word.Equals("RETURN", StringComparison.OrdinalIgnoreCase)
                    || word.Equals("BEGIN", StringComparison.OrdinalIgnoreCase) && !(Peek(0).Is("TRAN") || Peek(0).Is("TRANSACTION") || Peek(0).Is("DISTRIBUTED"))))
                {
                    control = true;
                    if (word.Equals("WHILE", StringComparison.OrdinalIgnoreCase) || word.Equals("GOTO", StringComparison.OrdinalIgnoreCase)) repeats = true;
                }
                // SET NOEXEC (or PARSEONLY, FMTONLY, SHOWPLAN_*) compiles a USE without running it: the session may stay where it was.
                if (word is not null && word.Equals("SET", StringComparison.OrdinalIgnoreCase) && Peek(0) is { Kind: Kind.Word, Text: { } option }
                    && (option.Equals("NOEXEC", StringComparison.OrdinalIgnoreCase) || option.Equals("PARSEONLY", StringComparison.OrdinalIgnoreCase)
                        || option.Equals("FMTONLY", StringComparison.OrdinalIgnoreCase) || option.StartsWith("SHOWPLAN_", StringComparison.OrdinalIgnoreCase)))
                    control = true;
                var change = false;
                // Ops.dbo.usp_deploy, or [usp_deploy], first in a batch: SQL Server runs it as EXEC would.
                if (batchStart && (!single || token.Kind == Kind.Quoted)) change = true;
                batchStart = false;
                if (intoPending)
                {
                    // A quoted name after INTO is a permanent table; #temp and @variable are not.
                    if (token.Kind == Kind.Quoted || token.Text![0] is not ('#' or '@')) change = true;
                    intoPending = false;
                }
                if (word is not null && Words.Contains(word))
                {
                    change = true;
                    if (word.Equals("CREATE", StringComparison.OrdinalIgnoreCase) || word.Equals("ALTER", StringComparison.OrdinalIgnoreCase)
                        || word.Equals("DROP", StringComparison.OrdinalIgnoreCase))
                        ObjectDdl();
                    else if (word.Equals("RESTORE", StringComparison.OrdinalIgnoreCase) && (Peek(0).Is("DATABASE") || Peek(0).Is("LOG")))
                    {
                        Take();
                        DatabaseNames();
                    }
                    else if (word.Equals("DBCC", StringComparison.OrdinalIgnoreCase) && Peek(0).Is("CLONEDATABASE")) Server = true;
                }
                // A procedure call: a bare sp_ or xp_ name, or the last part of a longer one.
                var procedure = last is { Length: > 3 } && (token.Kind == Kind.Word || !single)
                    && (last.StartsWith("sp_", StringComparison.OrdinalIgnoreCase) || last.StartsWith("xp_", StringComparison.OrdinalIgnoreCase));
                if (procedure) change = true;
                // A server procedure, bracketed bare names (EXEC [sp_addlogin]) included.
                if ((procedure || (changing || change) && single) && last.Length > 3)
                {
                    if (ServerProcedures.Contains(last)) Server = true;
                    if (AttachProcedures.Contains(last)) Everywhere = true;
                    if (last.Equals("sp_rename", StringComparison.OrdinalIgnoreCase)) renaming = true;
                }
                if (word is not null && word.Equals("ALL", StringComparison.OrdinalIgnoreCase) && Peek(0).Is("SERVER") && (changing || change)) Server = true;
                if (change)
                {
                    changing = true;
                    MarkCurrent();
                }
                // OtherDb.dbo.Obj and OtherDb..Obj name a database; a four-part name's first part is a linked server.
                if (changing && parts.Count == 3) Mark(parts[0]);
                if (word is not null && word.Equals("INTO", StringComparison.OrdinalIgnoreCase)
                    && !(previous is { } before && (before.Equals("INSERT", StringComparison.OrdinalIgnoreCase) || before.Equals("MERGE", StringComparison.OrdinalIgnoreCase)
                        || before.Equals("OUTPUT", StringComparison.OrdinalIgnoreCase))))
                    intoPending = true;
                // Only adjacent words make INSERT INTO: anything else between them ends what came before.
                previous = word;
            }
        }

        /// <summary>After USE: switches the current database to the name that follows, unless it is a query hint (OPTION (USE HINT (…)),
        /// USE PLAN N'…'). False when nothing was switched.</summary>
        private bool Use()
        {
            var name = Peek(0);
            if (!name.IsName || name.Go) return false;
            if (name.Kind == Kind.Word && (name.Is("HINT") && Peek(1) is { Kind: Kind.Other, Char: '(' } || name.Is("PLAN") && (Peek(1).Kind == Kind.Text || Peek(1).Is("N") && Peek(2).Kind == Kind.Text)))
                return false;
            Take();
            if (Peek(0).Kind == Kind.Dot) return false;
            if (name.Text is { Length: > 0 and <= NameChars } text)
            {
                useBatch = batch;
                Current = text;
                Visit(text);
            }
            return true;
        }

        /// <summary>After CREATE, ALTER or DROP: database DDL marks the databases it names and the server's own objects; DDL of the
        /// server's own objects marks them.</summary>
        private void ObjectDdl()
        {
            var next = Peek(0);
            // DATABASE SCOPED CREDENTIAL and the like only when the word after confirms it: a database may be named Audit.
            if (next.Is("DATABASE") && !(Peek(1).Kind == Kind.Word && InDatabase.TryGetValue(Peek(1).Text!, out var then) && then.Any(Peek(2).Is)))
            {
                Take();
                DatabaseNames();
            }
            else if (next.Kind == Kind.Word && ServerObjects.Contains(next.Text!)) Server = true;
        }

        /// <summary>The database names after DATABASE (DROP DATABASE IF EXISTS a, b; ALTER DATABASE CURRENT): each is marked, and so
        /// are the server's own objects, so the next check lists the databases again.</summary>
        private void DatabaseNames()
        {
            Server = true;
            if (Peek(0).Is("IF") && Peek(1).Is("EXISTS")) { Take(); Take(); }
            while (true)
            {
                var name = Peek(0);
                if (!name.IsName || name.Go || Peek(1).Kind == Kind.Dot) return;
                Take();
                if (name.Kind == Kind.Word && name.Is("CURRENT")) MarkCurrent();
                // RESTORE DATABASE @name: which database is not in the text.
                else if (name.Kind == Kind.Word && name.Text![0] == '@') { Changes = true; Everywhere = true; }
                else Mark(name.Text!);
                if (Peek(0) is not { Kind: Kind.Other, Char: ',' }) return;
                Take();
            }
        }

        private void MarkCurrent()
        {
            Changes = true;
            Add(Current);
            if (control || useBatch >= 0 && useBatch < batch) Flush();
        }

        /// <summary>Marks every database the script has been in that no change has marked yet.</summary>
        private void Flush()
        {
            for (; flushed < visited.Count; flushed++) Add(visited[flushed]);
        }

        private void Add(string? database)
        {
            if (database is null) FromStart = true;
            else databases.Add(database);
        }

        private void Mark(string database)
        {
            Changes = true;
            if (database.Length is > 0 and <= NameChars) databases.Add(database);
        }

        /// <summary>A name's parts: the first, then each after a dot (empty between two dots), as far as the dots go.</summary>
        private List<string> Parts(Token first)
        {
            var parts = new List<string>(1) { first.Text! };
            while (Peek(0).Kind == Kind.Dot)
            {
                Take();
                if (Peek(0).Kind == Kind.Dot) { parts.Add(""); continue; }
                if (!Peek(0).IsName) { parts.Add(""); break; }
                parts.Add(Take().Text!);
            }
            return parts;
        }

        private Token Peek(int offset)
        {
            while (ahead.Count <= offset) ahead.Add(Lex());
            return ahead[offset];
        }

        private Token Take()
        {
            if (ahead.Count == 0) return Lex();
            var token = ahead[0];
            ahead.RemoveAt(0);
            return token;
        }

        /// <summary>The next token, past whitespace and comments (line, and block comments, which nest in T-SQL).</summary>
        private Token Lex()
        {
            var n = sql.Length;
            while (at < n)
            {
                var c = sql[at];
                if (char.IsWhiteSpace(c))
                {
                    if (c == '\n') lineStart = true;
                    at++;
                    continue;
                }
                if (c == '-' && at + 1 < n && sql[at + 1] == '-')
                {
                    while (at < n && sql[at] != '\n') at++;
                    continue;
                }
                if (c == '/' && at + 1 < n && sql[at + 1] == '*')
                {
                    var depth = 0;
                    while (at < n)
                    {
                        if (sql[at] == '/' && at + 1 < n && sql[at + 1] == '*') { depth++; at += 2; }
                        else if (sql[at] == '*' && at + 1 < n && sql[at + 1] == '/') { depth--; at += 2; if (depth == 0) break; }
                        else
                        {
                            // A comment that runs past a line's end leaves its last line with no token before it.
                            if (sql[at] == '\n') lineStart = true;
                            at++;
                        }
                    }
                    continue;
                }
                var first = lineStart;
                lineStart = false;
                if (c is '\'' or '"' or '[')
                {
                    var close = c == '[' ? ']' : c;
                    at++;
                    var start = at;
                    var doubled = false;
                    while (at < n)
                    {
                        if (sql[at] == close)
                        {
                            // A doubled closing character is the character itself.
                            if (at + 1 < n && sql[at + 1] == close) { doubled = true; at += 2; continue; }
                            break;
                        }
                        at++;
                    }
                    var end = Math.Min(at, n);
                    at = Math.Min(at + 1, n);
                    if (c == '\'') return new(Kind.Text, end - start <= 16 && !doubled ? sql[start..end] : null);
                    // Only a name a database could have is kept whole; a longer one is a name all the same.
                    var text = end - start > NameChars * 2 ? "" : sql[start..end];
                    if (doubled) text = text.Replace(new string(close, 2), close.ToString(), StringComparison.Ordinal);
                    return new(Kind.Quoted, text);
                }
                if (char.IsLetter(c) || c is '_' or '@' or '#')
                {
                    var start = at;
                    while (at < n && (char.IsLetterOrDigit(sql[at]) || sql[at] is '_' or '@' or '#' or '$')) at++;
                    var go = first && at - start == 2 && sql.AsSpan(start, 2).Equals("GO", StringComparison.OrdinalIgnoreCase) ? GoLine(at) : 0;
                    return new(Kind.Word, sql[start..at], Go: go > 0, Repeat: go > 1);
                }
                if (char.IsAsciiDigit(c))
                {
                    // Digits, a decimal point and an exponent, or a 0x binary: a keyword may follow with no space (1DROP).
                    if (c == '0' && at + 1 < n && sql[at + 1] is 'x' or 'X')
                    {
                        at += 2;
                        while (at < n && char.IsAsciiHexDigit(sql[at])) at++;
                        return new(Kind.Number);
                    }
                    while (at < n && (char.IsAsciiDigit(sql[at]) || sql[at] == '.')) at++;
                    if (at + 1 < n && sql[at] is 'e' or 'E' && (char.IsAsciiDigit(sql[at + 1]) || sql[at + 1] is '+' or '-' && at + 2 < n && char.IsAsciiDigit(sql[at + 2])))
                    {
                        at += 2;
                        while (at < n && char.IsAsciiDigit(sql[at])) at++;
                    }
                    return new(Kind.Number);
                }
                at++;
                return c switch
                {
                    '.' => new(Kind.Dot),
                    ';' => new(Kind.Semicolon),
                    _ => new(Kind.Other, Char: c),
                };
            }
            return new(Kind.End);
        }

        /// <summary>After a line's first word GO: the rest of the line is only a repeat count, spaces and a line comment, as the
        /// script splitter reads a batch separator (not GO: as a label, nor GO beside other text). How many times it runs the batch
        /// (2 for a count above 1), or 0 when it is no separator.</summary>
        private int GoLine(int from)
        {
            var n = sql.Length;
            var i = from;
            var count = false;
            var times = 1;
            while (true)
            {
                while (i < n && sql[i] is ' ' or '\t' or '\r') i++;
                if (i + 1 < n && sql[i] == '/' && sql[i + 1] == '*')
                {
                    // A block comment beside GO is blanked as the splitter blanks it (it nests, and may end on a later line).
                    var depth = 0;
                    var crossed = false;
                    while (i < n)
                    {
                        if (sql[i] == '/' && i + 1 < n && sql[i + 1] == '*') { depth++; i += 2; }
                        else if (sql[i] == '*' && i + 1 < n && sql[i + 1] == '/') { depth--; i += 2; if (depth == 0) break; }
                        else { crossed |= sql[i] == '\n'; i++; }
                    }
                    // The splitter decides from the GO's own line: a comment that runs on past it leaves GO alone there.
                    if (crossed) return times;
                    continue;
                }
                if (!count && i < n && char.IsAsciiDigit(sql[i]))
                {
                    var digits = i;
                    while (i < n && char.IsAsciiDigit(sql[i])) i++;
                    // A count above 1 repeats the batch (leading zeros aside).
                    var value = sql.AsSpan(digits, i - digits).TrimStart('0');
                    if (value.Length > 1 || value.Length == 1 && value[0] > '1') times = 2;
                    count = true;
                    continue;
                }
                return !(i >= n || sql[i] == '\n' || sql[i] == '-' && i + 1 < n && sql[i + 1] == '-') ? 0 : times;
            }
        }
    }
}
