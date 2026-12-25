# Extensions

Part of the [platform proposal](platform-proposal.md). Status: the direction is settled: extensions are .NET assemblies
loaded in process, with safeguards. Varia compiles and deploys them, so it controls the interfaces. They have the full C#
language, and many of Varia's own parts are extensions too, with open source. The rest is my proposal. Only parts of it
were tried, in small prototypes on one Windows PC.

**The aim: Varia's own containers, tools and connectors can do nothing that yours cannot.** SSIS has no documented way
to write your own container, and its SQL Server Destination names a load format that [the
documentation](https://learn.microsoft.com/en-us/sql/t-sql/statements/bulk-insert-transact-sql) does not list. Building
your own features as extensions is not enough by itself: VS Code's Git extension uses [34 trial
interfaces](https://github.com/microsoft/vscode/blob/main/extensions/git/package.json) that others [should not publish
with](https://code.visualstudio.com/api/advanced-topics/using-proposed-api).

## What is an extension

An extension is C# code that adds something new to Varia, such as a step, a container or a connection to another system.
Most people only use them. For one method of your own, a [Script](platform-proposal.md#scripts) is enough.

| Kind | Examples | How it is written |
| --- | --- | --- |
| **Container in a graph** | Sequence, If, For each, While | Decides what runs next |
| **Tool in a Function** | Add, format a date, send a message | One plain C# method with a label |
| **Flow tool in a Function** | If, For, For each, While | While Varia compiles the Function, it says which basic statements to use, such as a branch or a loop |
| **Row step** | Filter, lookup, sort | A plain method, or code that takes whole batches. It can also [describe what it means](platform-rows.md#the-seam), so that a database can do the work |
| **Connector** | SQL Server, PostgreSQL, ODBC | Opens a connection that several steps can share, reads and writes batches, gets ready, commits, finds out what became of an old transaction, says [which row work its database can do](platform-rows.md#the-seam), and explains its [known errors](platform-executions.md#a-look-at-a-known-error) |
| **File store, file format** | SFTP, Excel | [Lists, reads and writes files](platform-files.md#sftp-ftp-and-file-stores), or turns bytes into rows |
| **Watched work** | An SSIS package | Starts work elsewhere, saves its id, looks at it and stops it, on any worker |
| **Host tool** | A Windows service | Check, apply and verify, as lists of [operations](platform-automation.md#how-it-works) |
| **Event, alert channel, webhook check** | RabbitMQ, Teams | Looks for something new, or sends a notice |
| **Password source** | [Another vault](platform-secrets.md#another-vault) | Fetches a password by its path, or a token with its end time |

## Forms and looks

Our own steps need far more than text boxes: a column mapper, tables from a live database, a drafted `CREATE TABLE`. If
they are extensions, yours must have the same. So **an extension describes its panel and supplies C# methods, and Varia
draws it.** The names here are invented:

```csharp
[Step("Load table", Icon = "database", Summary = "{Mode} into {Table}")]
public sealed class LoadTable
{
    public required Rows Rows { get; set; }
    public required Connection Target { get; set; }
    [Choices(nameof(Tables))] public required string Table { get; set; }
    [Fixed("It decides which settings you see"), Default(LoadMode.Add)] public LoadMode Mode { get; set; }
    [ShowIf(nameof(Mode), LoadMode.Merge)] public string[]? Key { get; set; }

    public static async Task<ChoicePage> Tables(Draft<LoadTable> now, Search search, CancellationToken stop)
        => now.Known(s => s.Target, out var target)
            ? await Catalog.FindTables(target, search, stop)
            : ChoicePage.AskFor(nameof(Target));
}
```

`Draft` is there because a setting can be a variable or C#, with no value until the graph runs. `Catalog` is the
extension's own code.

**What is data, not code:** name, icon, help, sections, defaults, when a setting is shown, lanes and ports, output
columns, results, the variables a container adds, and what may be dropped on it. The build reads these without running the
extension, and saves them with the project and the release. So a graph and its panels open, and its C# is checked, even
without the extension. Its lists, checks and buttons need it, and so does building.

**The controls Varia offers:**

- Plain fields, a duration, a column, and a type or method of yours
- A code box with the editor Varia already has, for SQL, C#, PowerShell, JSON, text, or text with C# in it
- A searchable picker, where you can always type the value instead
- One grid with three uses: a table of rows (as in Switch), a column list, and a column mapper
- A sample view, with raw text beside typed rows
- A tree to pick fields from, for JSON and XML
- Fields made from an answer, such as a script's parameters
- A text view, such as the exact SQL, that can show differences
- A *part*: pick a file format, and that extension's own settings appear in place

**The methods an extension can supply:**

| Method | Gives | Runs when |
| --- | --- | --- |
| **Choices** | A page of a list | You open or search it |
| **Describe** | Columns, parameters, keys | You connect or refresh. The answer is saved |
| **Sample** | Some data, with errors marked | You pick a text file, or change how it is read |
| **Check** | Messages, each on its setting | You edit or build |
| **Show** | The SQL or request. Parts known only during a run are marked | You open that view |
| **Button** | A message, a change to accept, or a draft to edit and run | You press it |

**When this code may run.** Never because a graph opened, and never in a project you have not trusted. If a pull, a merge
or another branch changed an extension's code, Varia asks first. `rune check` runs none of it unless you say so, because a
stranger's pull request could bring its own. It has a process of its own on your computer, with limits, so one that hangs
ends neither the app nor an execution. From stage 3 the designer can also run it on a worker of an environment, but only
in a version accepted there, and only for someone who may [run unsaved work](platform-servers.md#permissions) there, which
Production blocks. *Sample* also needs *See row data*. A test button in Rune Operation, such as **Test connection**, needs
the right to change what it tests.

**On the canvas,** an extension supplies an icon, a summary line, ports and lanes. Varia draws the shape, colours, errors
and progress.

**Left out for now:** HTML, JavaScript, drawing of your own, pages, and items in the main menus.
None of our planned extensions needs them. One set of controls keeps the keyboard, themes and screen readers working. The
tools that let add-ins bring their own page code paid for it later:
[Grafana](https://archive.grafana.com/docs/grafana/v10.4/developers/angular_deprecation/) removed one kind of plugin, and
[Airflow 3](https://airflow.apache.org/docs/apache-airflow/stable/howto/custom-view-plugin.html) replaced another. If a
real extension cannot be made good this way, one control could later get an isolated frame.

**The catch:** we decide which controls exist, so we can add one the day our own step needs it. To keep it fair, it
becomes public in that same release.

## Written, compiled and deployed in Varia

1. **Write** it as C# source in a project of its own, beside yours or in another repository. Breakpoints should work in
   it as in any other code.
2. **Compile.** Varia calls the compiler itself, in a short-lived process, because a strange source file can crash the
   compiler (tested). It never runs a package's own build scripts, analyzers or source generators. Only the
   generators that come with .NET run. This holds for every project that Varia compiles, also in `rune check`.
3. **Check.** Varia lists what the code uses: files, network, other programs, code that is not .NET, packages, and
   *reflection*, which can reach the private parts of other code. Nothing is banned. The list is for the person who
   approves it, and it can miss things. In a test, code that wrote a file got past it.
4. **Approve.** In Production, an administrator approves the exact version, by its hash (a fingerprint of the file). A
   release pins that version. Other environments accept an extension whose source is in the same project, like any other
   code of that project. Everywhere on a server, approval is needed for ready-made packages, for source from another
   repository, and for code that runs [beside the server](#where-it-runs). On your own laptop, your own code needs none.
   An approval counts for the whole server, because the code runs with the worker's account in every project. Extensions
   that come with Varia count as approved with each update.
5. **Load.** Each extension is loaded separately, so two can use different versions of one library. An extension can also
   name another that it builds on, and then uses that one's copy (tried in a small prototype). So your own step can use
   `SqlBulkCopy` on a connection that our SQL Server connector opened. A Script builds on the connectors it uses. All
   others share only .NET's own types, such as `DbConnection`.

When an interface changes, compiling again shows the mistake at build time, where a ready-made file would fail while
loading (tested).

**Ready-made packages are allowed,** such as a database driver that Varia cannot compile. They are pinned by version and
hash, and labelled *contains code Varia cannot read*. Our own SQL Server connector carries that label too, because
Microsoft's driver is such a package.

## Where it runs

| Work | Process |
| --- | --- |
| Executions | The process that each execution already has on a worker |
| Events that need a connection, such as a folder or a queue | A process on a worker, apart from any execution |
| Lists, checks and buttons while you design | A process of their own on your computer. From stage 3, also on a worker of an environment |
| Test buttons in Rune Operation | Where the real work will run |
| Webhook checks and alert channels | One small Varia program beside the server, under an account of its own |

I recommend that extension code never loads into the Varia Server or the desktop app itself. Rows never cross to another
process because of this, so it costs no speed.

## The core decides and saves

The *core* is the part of Rune that is not an extension. When something happens, such as *started* or *a step ended*, it
gives the container its saved state and asks what to do. The container answers with new state and commands, such as *start
this lane*, *wait* or *finish*. For example, when file 1 has been loaded, For each answers *start file 2*. It never saves,
commits or runs a step itself. The core saves the answer and the new work together, and asks each container about one
event at a time. If the process dies first, the core simply asks again.

Six containers written this way took 73 lines, and the core knew none of them by name. A real process was killed at 744
points, and every result matched a clean run.

**Only the core does these,** and this list is public, so that everyone can see what no extension can do, ours included:

- Saving progress, the queue, retry, history, and deciding that a result is Unknown.
- [Permission to commit](platform-recovery.md#ask-before-committing), and holding a transaction. A container may ask for
  one.
- Stop, timers and time limits, and Catch and Finally on every container.
- Order wires, variables, expressions, the compiler, canvas and debugger.
- The few basic statements that Functions compile to: branch, loop, catch an error, clean up, call, wait, run at the same
  time, assign, jump.
- Sign-in, permissions, approvals, secrets and the audit record.
- Alerts by mail and signed webhook, which must work when an extension does not.
- Data Flow itself, Stage, schedules, help while you type SQL, and signing in through a browser.

**Passwords.** Varia's own store and other vaults offer the same *password source* to a connection. The [server
key](platform-secrets.md#one-key) stays in the core, and no extension sees it.

### A commit

A connector does everything except the commit, then says *ready*. The core asks for permission and tells it to commit.
It answers *committed*, *failed* or *unknown*. *Failed* means that the target itself said no. Later it may be asked
again, perhaps on another worker, and gets a note it left for finding the old transaction. Code that opens its own
connection can commit without asking. There the rule is its publisher's promise.

## What the safeguards do

| If an extension | Then |
| --- | --- |
| Throws an error | The step fails, like any other. On a background thread, it ends the process, like a crash below |
| Loops for ever in code Varia compiled | Stop ends it, through a check that Varia adds to every loop |
| Loops for ever inside a library | If Stop or a time limit does not end it, Rune ends that execution's process on this worker, and [other pieces in it](platform-workers.md#how-work-reaches-a-worker) run again. A graph's cleanup lanes still run. Cleanup inside a Function does not, and is listed as still owed |
| Overflows the stack, or crashes in native code | That execution's process ends. The worker, the server and other executions carry on |
| Breaks a container's rules, such as starting a step twice | The core refuses the answer and the container fails |
| Starts another program | Rune ends that program with the execution, if it was started through Rune's tools. Otherwise it may keep running, and that is the publisher's responsibility |
| Has a mistake in its logic | Not caught. The test kit finds some |
| Wants to do harm | **Not stopped** |

**Approved or accepted means trusted.** .NET has no safe way to hold hostile code inside a process, and [Microsoft says
so](https://learn.microsoft.com/en-us/dotnet/core/tutorials/creating-app-with-plugin-support). Such an extension can reach
whatever the worker's account can, other executions included. The words are *checked and approved*, never *safe*. For one
you trust less, use a worker pool with its own account and only the passwords it needs.

## Speed

Measured on one Windows PC, in batches of 10,000 rows:

| Six small steps | Built in | As an extension |
| --- | --- | --- |
| Joined into one loop | 1.9 ns per row | 2.0 ns per row |
| Six separate steps, a batch at a time | 5.9 | 5.8 |
| Six calls for every row | 10.3 | 10.6 |

So what costs time is how code is called, not who wrote it. Rows cross into an extension in batches, for our own steps
too. Simple row steps are joined into one loop. A check for Stop on every row raised the first line to 2.1 ns. A
separate program added about 40 ns of processor time per row.

## How Varia uses it itself

| Stage | Built as extensions |
| --- | --- |
| 0 | For each as a prototype, in a graph and in a Function. Panels for For each, SQL Server write and one text file, made from descriptions only |
| 1 | The graph containers except Data Flow, the row steps, Check table and Compare, and the file and SQL Server connectors, with their panels |
| 3 | Events except schedules, with RabbitMQ as the first queue, Teams alerts, password sources, the SFTP and FTP file stores, the PostgreSQL and web API connectors, the program and SSIS package steps |
| 3b | The tools in Functions |
| 4 | Host tools |

- **Same rules for ours.** They use only the public interfaces, and the build fails if one does not. In a second test they
  get an unknown publisher and new names, and must still work, panels included.
- **One test kit for everyone.** It kills the process at every point where the step talks to something, and between those
  points, then retries, and compares with a clean run. A container that kept a counter in memory, not in its saved state,
  looked right in a clean run, and gave wrong rows after 22 of 66 kills.
- **The interfaces stay on trial until stage 6.** One is frozen only after two different extensions have used it. Until
  then they can change, and everyone's code is compiled again.

## Not yet known

- After Stop, cleanup must still run. In the prototypes, the check for Stop also stopped the cleanup.
- Whether one container can serve graphs and Functions. It would need a second part that becomes plain C#. I suggest one
  name and one look, with either part optional.
- Whether a described panel can be as good as one written by hand. No panel has been built.
- What the prototypes left out: Switch, For, For each target, approvals and Break as container extensions, memory
  limits, a real database, Linux, a Mac, and a debugger.
