# Varia Platform proposal

Status: for discussion. Nothing here is built. *Varia* is the whole product, and *Rune* is its new part, which builds and
runs workflows. [platform-mock](platform-mock/README.md) is a clickable mock of every screen. Open
[index.html](platform-mock/index.html) in a browser.

These areas have their own page:

- [Working in the designer](platform-designer.md): notes, settings that are not fixed, debugging
- [Moving rows](platform-rows.md): schemas, row steps, changes, work inside the database
- [Checking and comparing data](platform-checks.md)
- [Web APIs and nested data](platform-web.md)
- [Files and programs](platform-files.md): text files, SFTP and FTP, programs, SSIS packages
- [Containers](platform-containers.md)
- [Functions: a complete visual language](platform-functions.md)
- [Machines and deployments](platform-automation.md)
- [Targets and their values](platform-targets.md): hosts, groups, customers, and running on only some of them
- [Reaching a machine](platform-access.md): SSH, Windows remoting, administrator rights, facts
- [Host steps](platform-host-steps.md): files, packages, services, users and more
- [Configuration files](platform-config.md): templates, and settings files of applications
- [Built files and machine history](platform-builds.md)
- [Executions and retry](platform-executions.md)
- [Jobs, events and alerts](platform-events.md)
- [Calendars](platform-calendars.md)
- [Moving from SQL Server Agent](platform-agent.md)
- [Servers, sign-in and permissions](platform-servers.md)
- [Workers and scale](platform-workers.md)
- [Running Varia Server day to day](platform-operating.md): command line, logs, audit, backup
- [Surviving failure](platform-recovery.md)
- [Secrets](platform-secrets.md)
- [Extensions](platform-extensions.md)
- [What is in and what is out](platform-parity.md)
- [What other tools learned the hard way](platform-lessons.md)

**What Varia is:**

- **Canvas and language.** One canvas, with Data Flow as an explicit container. Loops and branches are containers that
  nest, as in SSIS. Functions are a complete language, and expressions are C#. A Graph and a Blueprint are the same kind
  of file, and a Blueprint must declare what it takes and returns. Rows pass through it with their extra columns, unless
  its author makes the input strict.
- **Running.** Jobs and events live in the control plane, like SQL Server Agent, and are enabled or disabled. A job runs
  one execution at a time. A called graph runs inside the same execution. Variables last for one execution and its
  retries, and a graph that must keep a value saves it with a step. A retry is a new execution whose parent is the
  failed one. Each job sets how long a failed one can pick up where it stopped, 24 hours unless you change it.
- **Your choice.** How a graph loads, what happens to bad rows, and what happens to a start when the job is busy or
  after a half-finished load. [Graphs do only what you put in them](#your-graphs-do-only-what-you-put-in-them).
- **Servers.** Workers are there from the first step. Varia connects to several servers at once. A release has [one
  number](platform-servers.md#one-number-everywhere), the same on every server. You sign in through OpenID Connect, a
  built-in account, or a Windows domain, on Windows servers first. In Production, a person approves each release by
  signing in again, unless the administrators turn that off. Production blocks remote debugging unless the administrators
  allow it. A second person is off by default, with a switch per environment. Companies can make their own roles. The
  first server ships with [its own watchdog](platform-workers.md#if-the-server-dies), and the guided setup for high
  availability waits for a later stage.
- **Secrets.** The server stores them with post-quantum, NIST-approved encryption and [one
  key](platform-secrets.md#one-key), which Varia makes or you provide. FIPS 140 is not a goal for now. An extension can
  link another vault.
- **Extensions** are .NET assemblies that Varia compiles, deploys and loads in process, with the full C# language. Many of
  Varia's own parts are [open extensions](platform-extensions.md) too. The first connectors are SQL Server, files,
  PostgreSQL, web APIs over HTTP and BigQuery, in that order. The first message queue is RabbitMQ.
- **Scope.** The full scope stays, built in steps. Rune also stands in for Ansible and deployment tools, right after the
  first server. Checking a change before it is merged stays with your Git tools, which can run `rune check`. Varia is an
  MIT-licensed hobby project by one person.

## The short version

The idea holds together, and there is room for it. Kestra, Windmill, Dagster and n8n each charge for or cap some of
sign-in, roles, audit and promotion. Apache NiFi gives sign-in and roles away, but it is a Java flow system. I found
none of them pairing free governance with declared commit points and loads that resume where they stopped.

### Your graphs do only what you put in them

Varia never creates a table, a file or anything else in your systems as a hidden side effect. A tool you placed in a
graph, or a button you pressed, may create anything. A SQL destination can make its table, for example, as in SSIS. What
Varia itself needs, it keeps on the Varia Server.

The designer shows the exact statements and settings that a step sends. If something is left half done, Rune names it
and leaves it to you.

### Five choices

The design rests on five choices:

1. **One canvas.** Steps, containers and Data Flows sit side by side. A **Data Flow** is a container that rows stream
   through. It opens in place, and also [full size](#in-place-and-full-size), on the same canvas.
2. **One contract.** Built-in tools, Blueprints, Functions, Scripts and extensions look the same from outside: typed
   ports, settings, connections, effects, permissions, and the capabilities they need from a worker.
   [Extensions](platform-extensions.md) has the details.
3. **One build.** The designer, command line and server run the same unchangeable package (a *bundle*) on the same
   engine.
4. **One record per execution.** Every screen reads the same history: what ran, which plan was chosen, what committed,
   what was skipped and why, and what is still unknown.
5. **Executions live outside the desktop app.** Closing or updating Varia never touches one.

The biggest risk is scope. This is several products for one person to build, so each stage of the [build
order](#build-order) has to be useful by itself.

## Four products, one shell

| Product | You go there to | It owns |
| --- | --- | --- |
| SQL Workbench | Write, run and tune queries | Personal connections, query results |
| SSIS Studio | Maintain, run and assess existing SSIS projects | DTSX projects, SSISDB deployment |
| Rune Engine | Design, test, build and deploy graphs, Blueprints, Functions, Scripts | Files: projects and bundles |
| Rune Operation | Schedule, watch, approve, repair, control access | Environments: releases, jobs, events, executions, secrets, workers, artifacts, access |

They share one window, theme, command palette, C# editor, results grid, canvas and Git view. The line between the last
two is strict: Rune Engine never changes an environment except by deploying to it, and Rune Operation never changes a
graph. Rune Operation connects to [several servers at once](platform-servers.md). What makes the four one platform is
the paths between them:

- A Workbench query becomes a source step with **Use as Rune source**, parameters and columns included. Values that you
  declared for a test stay out.
- A table in Object Explorer could show which graphs read or write it. This is [not
  decided](platform-parity.md#governance). Until then, Varia answers it inside one graph, and searches the files for the
  rest.
- A failed execution opens the exact query, on the right connection, in the Workbench. If the statement writes, its values
  are not declared there, so it cannot run by accident. A PostgreSQL query opens as text only.
- An SSIS package runs as a step in a graph, long before anyone converts it.
- An execution opens the deployed version of its graph, not whatever is on the current branch.

Workbench connections stay personal. A Rune project declares named connection *slots*, and each environment fills them.
You can point a slot at a personal connection while developing, and that link never enters Git. It may [lead to
Production](platform-designer.md#running-on-your-own-computer).

A **web version** of Rune Operation comes last in the [build order](#build-order). It is for watching and repair: see what
runs and what failed, stop, retry or run a job, enable or disable it, and answer a waiting step. Approving a Production
release, entering passwords, editing jobs and designing graphs stay in the desktop app and command line. That keeps the
first web version small. It does not come earlier for people on call: until then, they need one of those two. On a phone
they can at first only see an unknown result, not [settle it](platform-recovery.md#did-it-arrive).

### The same on every screen

- **One repository per window.** You switch it with the name at the top. Varia opens in the product where you closed it,
  and Alt+1 to Alt+4 change between the four.
- **Keys.** Ctrl+Shift+G opens Git everywhere. Search opens with Ctrl+Q on Windows, and with F1 on Linux and macOS, where
  Ctrl+Q or Cmd+Q closes programs. It also finds the error texts of executions that you may see, but never rows.
- **Lists have no standing buttons.** The actions of a row are in the panel of the selected row and in the right-click
  menu. The main one also shows on the selected row and on the one under the pointer. The keyboard reaches all of them.
  Rows are compact, unless something in them needs more height.
- **One filter control per list.** Up to about four choices stand side by side. More go into one **Filter** list, with
  counts. A choice without results is hidden, unless it is the chosen one. Round chips only show a state.
- **Narrow windows.** Below about 1400 pixels, the side bar becomes a strip of icons. Each opens its part over the page,
  where you can pin it.
- **Production is marked in red,** in [a few fixed places](platform-servers.md#several-servers-at-once).

## The words, and when to use each

| Thing | What it is | Use it for |
| --- | --- | --- |
| **Graph** | A workflow that a job or a person can start, and that other graphs can call | Work with history and recovery |
| **Data Flow** | A container that rows stream through | Reading, changing and loading rows |
| **Stage** | Rows that one Data Flow saves for a later one | A point where a retry can pick up |
| **Blueprint** | A graph made only to be called, with declared inputs and outputs, which can be rows | Any reusable piece, from *Send Slack message* to *Clean address* |
| **Function** | Visual code: variables, events, loops and calls, compiled to C# | Pricing, row components, event handlers, whole automation steps |
| **Script** | C# you write | Whatever you would rather write than draw |
| **Extension** | C# code that Varia compiles against its public [interfaces](platform-extensions.md) | New containers, tools, row steps, connectors, kinds of event, alert channels, password vaults |
| **Tool** | Anything you can drop on a canvas | |
| **Event** | Something that can happen, defined once on the server | Schedules, webhooks, files, alerts |
| **Job** | One graph, its values, the events that start it, and its rules | Running work unattended |
| **Execution** | One start of a graph, with its own number and history | |
| **[Target](platform-targets.md)** | A host, database or customer that a graph does the same work for | Machine setup, deployments, one graph for many customers |
| **Varia Server** | The program that keeps jobs, releases and history, and hands work to workers. *The server* alone means this, not your SQL Server | |
| **Worker** | A process that runs the pieces of executions. A *pool* is a group of [workers](platform-workers.md) | |
| **Runner** | An optional small program that carries out operations on a host, if you turn it on there. Not a worker | |
| **Artifact** | A [built file or folder](platform-builds.md) with a name and version, identified by its hash | Deployments |
| **Bundle** | The built, unchangeable package a worker runs | |
| **Release** | A bundle with [its number](platform-servers.md#one-number-everywhere), such as *finance 41*. It is the same in every environment | |

A `.graph` and a `.blueprint` are the same kind of file, opened in the same editor, and both [run inline when
called](platform-executions.md#calling-a-graph). A Graph has parameters and results, which are plain values, and a job
can start it. A Blueprint cannot be started. It must declare what it takes and returns, even if the list is empty, and
that can include rows, so it can sit inside a Data Flow. **Save as Blueprint** proposes connections and literals as
inputs, and leaves the original Graph as a one-step caller, so nothing is duplicated.

**SSIS Studio already ships "blueprints"**: copied fragments with typed slots, but no outputs and no live call. On
screen, those will be called *templates*. Existing repositories contain `blueprints/<name>/blueprint.json`, so
the reader must keep accepting it. **No C# namespace may be called `Rune`**, or scripts using .NET's own
`System.Text.Rune` stop compiling (tested). `Varia.Rune` breaks Varia's own code the same way, so the namespace is
`Varia.Sdk`.

## Project structure

```text
acme-data/                          a repository (the workspace)
  rune.workspace                    optional: lists the projects
  finance/
    rune.project                    connections and parameters, declared once
    rune.lock                       exact version and hash of everything used
    orders/
      load-orders.graph
      load-orders.layout            positions only, safe to delete
      changed-orders.sql
      save-loaded-to.sql
      price-line.function
      order.types                   structs, enums and interfaces
      tests/late-orders.fixture     sample input with expected output
    shared/
      clean-address.blueprint
      TaxRules.cs
      laptop.targets                machines for runs on your laptop. Environments keep their own
  address-tools/
    rune.project                    a library used by finance
```

- **New project makes a Git repository for you,** unless the folder is in one already. It stays on your computer, and you
  need no Git server. Varia uses the Git that is installed, and says so if there is none. If something is not committed
  when you deploy, the deploy screen offers to commit it first, so every release comes from a commit.
- **Folders mean nothing to the engine.** The file extension says what a file is. Nest and group any way you like.
  `blueprints/` is a default the designer offers, not a rule.
- **Moves are safe.** Graphs, Blueprints and Functions carry a short permanent id, and references hold both path and id. A
  project has one too, in the first line of `rune.project`. SQL and C# files stay plain and are found by path. A path or
  link that leads outside the repository is an error, because it could pull in a private file of whoever opens or builds
  the project. Varia updates those paths when you move a file, and `rune check` names any that broke elsewhere, along with
  ids duplicated by copying a file.
- **Connections and parameters are declared once per project.** Graphs use them by name, and an unknown name is an error.
  A Blueprint or library declares its own slots, which the caller maps. A server knows a value by the name of its
  parameter. So a rename says which servers have a value, and the next deploy offers to carry it over.
- **Libraries can be next door.** A project uses a library in the same workspace directly. Such a library has no versions,
  so it is compared with the last commit on main. Publish it as a NuGet package only when another repository needs it, so
  existing private feeds work. The project's lockfile pins every direct and indirect version by content hash. If two
  libraries disagree about a third, the build stops and shows both paths.
- **A project deploys whole, and only changes count.** Each graph is hashed with everything it reaches, so the deploy
  screen can say "2 graphs changed, 41 identical", and only the changed parts are sent.
- **Friday hotfixes have a path.** When main holds unfinished work, **Fix this release** opens a branch from the exact
  sources that are running, in a folder of its own (a Git worktree), so files that you have changed can stay as they are.
  You change one graph and deploy, and Varia warns until the fix is also on main.

### The file format

One statement per line, in the order you wrote it, wires written on the step that receives them, defaults left out, no
coordinates. `rune.project` records which version of Rune's rules and defaults the project was written for. A newer Rune
keeps them until you move the project up, and lists every graph that would change. Longer SQL and C# live in real files,
so blame, review and IntelliSense work normally.

```kdl
graph load-orders id=g7k2m9qx {
  doc "Load changed orders, price them, and set bad rows aside"

  step last tool=sql.query id=s2w5n {
    connection warehouse
    query "SELECT Version FROM etl.LoadedTo WHERE Name = 'orders'"
    returns one-row
  }
  step now tool=sql.query id=s5j9p {
    connection sales
    query "SELECT MIN_ACTIVE_ROWVERSION() AS Version"
    returns one-row
  }
  dataflow extract id=d3f7a {
    after last on=success
    after now on=success
    step changed tool=sql.read id=s4hx1 {
      connection sales
      query file="./changed-orders.sql"
      bind low from=last.Version
      bind high from=now.Version
    }
    stage keep id=s1k8d {
      in rows from=changed.rows
    }
  } // extract
  dataflow price-and-load id=d8m2e {
    if-unknown run-again
    step clean call="../shared/clean-address.blueprint" ref=b9q3tz id=s8c2p {
      in rows from=extract.keep
      map Address from=ShipAddress
      set default-country "NO"
    }
    step price call="./price-line.function" ref=f2w8nd id=s3v7r {
      in rows from=clean.good
    }
    step load tool=sql.write id=sm51d {
      in rows from=price.rows
      connection warehouse
      target "dbo.OrderLines"
      mode merge key=OrderLineId
    }
    step rejects tool=file.write id=sw0rb {
      in rows from=clean.rejected
      connection landing
      path value=#"$"rejects/orders-{Convert.ToHexString(last.Version)}.csv""#
      write temporary-name=#true
      if-exists replace
    }
  } // price-and-load
  step save tool=sql.run id=s9r4c {
    after price-and-load on=success
    connection warehouse
    query file="./save-loaded-to.sql"
    bind high from=now.Version
    saves-progress #true
    if-unknown run-again
  }
  step notify tool=mail.send id=s6t4y {
    after save on=success
    connection mail
    to "data-team@example.com"
    subject "Orders and rejects written"
    if-unknown run-again
  }
}
```

The first two steps read how far the last execution got and how far this one can go, and `save` [keeps the new
value](platform-executions.md#keeping-a-value-between-executions) once the load has committed. A step can also have a
`title`. The canvas shows it, while wires and C# use the short name.

This is KDL 2, a small published text format, with stricter rules on top. Its braces suit deep nesting, where YAML relies
on indentation. Few editors and review sites know it, so Varia supplies the colouring, checking and merging. In a
nine-case merge test, statement-per-line files conflicted twice where a Node-RED-style JSON file conflicted five times.
The last two cases need a tool that understands steps, and a clean text merge can still produce a broken graph. So `rune
merge`, a visual diff and `rune check` in CI are part of the product. **New project** writes the `.gitattributes` for it,
and Varia asks once per copy of a repository whether Git may use `rune merge`. After a clean merge, Varia offers the tests
before **Finish**, because the result can still be wrong. It does not run them by itself.

**Edits stay small, so a review as plain text works.** The designer follows these rules:

- **It changes the text in place** and never writes the whole file again. Opening and saving changes not one byte, and
  undo gives back the same bytes.
- **An edit touches only the lines it needs.** Order, spacing and comments stay. A moved step takes its comments along.
- **A step keeps its id** when it is renamed, moved or wrapped.
- **Dragging a node never changes the graph file,** because positions live in the layout file. Which containers are folded
  is remembered on your computer, never in Git.
- **Every container ends with its name,** as in `} // extract`, or with its kind if it has no name, as in `} // if`. The
  designer writes it, and `rune check` reports a wrong one. Without it, a clean text merge can put a step outside its
  transaction.
- **The visual diff says where a change sits:** the step, its containers, and moves in words, such as *close-batch moved
  out of publish (transaction)*. Plain text often hides this, in any format. Beside a change, **What that means** is
  written by Varia from fixed rules, with no AI.

In one small test on a graph of 61 steps, the same edits changed 200 lines in KDL and 249 in YAML.

**Opening a graph never connects to anything.** When you connect a source, its columns are saved in a file beside the
graph, so the designer and `rune check` work offline. **Refresh columns** reads them again and shows what changed. For a
query, both ask the database to describe the result and never run it. If the database cannot, you type the columns, or
press **Run once to read columns**, which first shows the exact statement. Running a graph never changes a project file.

Only the .NET side parses these files. The designer receives a model and sends edits, because two parsers would drift.

## The canvas

```mermaid
flowchart LR
  last[Where did we stop?] --> F1
  now[How far can we go?] --> F1
  subgraph F1 [Data Flow: extract]
    changed[Read changed orders] --> keep[(Stage)]
  end
  subgraph F2 [Data Flow: price and load]
    clean[Clean address<br/>Blueprint] -->|good| price[Price line<br/>Function] --> load[Load<br/>repeatable]
    clean -->|rejected| rejects[Bad rows file<br/>repeatable]
  end
  keep -->|saved rows| clean
  F2 -.after success.-> save[Save how far] -.-> notify[Mail<br/>at least once]
```

SSIS makes you choose between two surfaces and jump between them. Rune has one. A **Data Flow** is a container on it, like
a Sequence, but for rows. Inside, **row wires** carry batches and every step runs at the same time. Outside, **order
wires** say what comes after what. A row step that you drop or type outside a Data Flow gets a Data Flow of its own around
it. No message asks for one.

1. **A Data Flow succeeds, fails and retries as one.** *Retries*, *Wait between tries* and [*If the result is
   unknown*](platform-recovery.md#did-it-arrive) are set on the Data Flow only. A step inside shows one line instead, such
   as *Retries: set on Price and load*, with a link. A retry starts it over but skips whatever Rune has recorded as
   committed. To load a big table in parts, so that a kill at 90% repeats only the missing parts, draw a [For each around
   it](platform-containers.md#loops-for-big-and-wide-work).
2. **It holds row steps only.** Any other container can hold a Data Flow, but a Data Flow cannot hold a loop or an order
   wire. To branch by row, use a split. To loop within a row, use a Function. To group steps, use a Blueprint.
3. **Rows leave a Data Flow only through a Stage**, which saves them durably. The next Data Flow reads from that Stage and
   starts only when the Stage is complete. If the first was caught, switched off or not chosen, its reader counts as not
   chosen too. A Stage is how you add a restart point.
4. **Rows of an output that nobody connected end there.** The build warns, and the count stays visible. An [error
   port](platform-events.md#bad-rows) is different: there, a bad row with nowhere to go fails the step.

#### In place and full size

You can edit a Data Flow in place on the large canvas. Double-click its header, or press Enter on it, and it opens full
size, with the path in the toolbar. Esc goes back. It is the same canvas, panel, lower pane and file, and every edit works
in both.

**Two destinations** on the same database connection can be marked *commit together*, which the designer suggests. They
then publish in one transaction, in the order you list them, which covers order headers with lines and expire-then-insert
dimensions. One connection can load only one table at a time, so rows for the later ones wait on the worker until the one
before has all of its rows. The locks on both tables last until the end. Two Stages cannot be marked this way in the first
version.

Without the mark they commit separately, and a retry
skips the finished one. That is safe only if the second attempt sees identical rows and every step in between gives the
same answers. A live table cannot promise that, so the compiler asks for a Stage after the source or an explicit "these
may differ". That is why the example has a Stage. One filled beside a destination counts as a second destination here.

**Outcomes.** A step, container or Data Flow ends as succeeded, failed, canceled, not chosen (a condition went the other
way) or blocked (something it needed did not succeed). Branches not chosen are ignored where paths rejoin; blocked ones
block. If some destinations committed, a failed Data Flow is shown as *partly committed*. No order wire fires while a
result is unknown. An execution that was stopped with such a result shows *Unknown*, and says who stopped it.

**The quality bar.** Every action works from the keyboard and can be undone. Arrow keys walk along the wires, and Alt with
an arrow moves the step. Graph and text open side by side. A run paints its state, counts and errors onto the canvas you
designed on. A 500-step graph pans without dropping frames. Tidying the layout is always something you ask for: adding one
node moved 67 of 100 in one test of automatic layout.

### Containers

Loops, branches and sequences are containers, like those in SSIS, and nest to any depth. From outside, each is one node
that succeeds or fails as a whole, with its own variables and optional Catch and Finally lanes. A Graph resumes inside a
loop and repeats only the items that failed, where SSIS runs the whole loop again. [The containers
page](platform-containers.md) has the rules, and shows how to loop over a big load or many servers.

### Blueprints

A Blueprint takes in and gives back **whatever its author decides**: values, lists, objects, files, connections, rows,
or nothing at all.

```kdl
blueprint send-slack-message id=b4k7wd {
  input workspace type=connection kind=slack
  input channel type=string
  input text type=string
  input thread type=string nullable=#true
  output message-id type=string
  output link type=string
  output response type="Slack.PostMessageResponse"
}
```

The caller sees one step with four fields to fill. Later steps can use `slack.link` or anything in the full response. A
failed call is an error like any other step's, so the caller can catch it.

**Rows are one more type.** A Blueprint that takes rows also says which columns it needs:

```kdl
blueprint clean-address id=b9q3tz {
  input rows type=rows {
    column Address type="nvarchar(200)"
    column PostalCode type="nvarchar(20)" nullable=#true
  }
  input default-country type="nvarchar(2)"
  output good type=rows from=rows {
    column Region type="nvarchar(40)"
  }
  output rejected type=rows from=rows {
    column Reason type="nvarchar(400)"
  }
  output rejected-count type=bigint
}
```

**Extra columns pass through.** This Blueprint asks for two columns. Connect a table with 40, and the other 38 come out
the other side untouched and fully typed, with `Region` added. So one Blueprint serves orders, customers and suppliers.
This is the default. The author can make an input strict with `schema strict`, for example for a file with a fixed layout
or data that leaves the company.

- **The Blueprint is not given what it did not ask for.** Inside, every step, Function and Script sees *and 38 more*,
  without names or values. A step in there that writes rows somewhere writes only columns it names. All of it runs [in
  process](#where-code-runs) and shares the execution's memory, so this stops mistakes, not theft.
- **Outputs say what they carry.** `from=rows` means the row that came in, with its extra columns. Listed under it are the
  columns the Blueprint adds or changes. An output without it, such as totals per region, gives only the columns it lists.
  An output can carry the extra columns of one input only. A join lists what it wants from the other input. A union of two
  inputs lists every column, even if the union itself passes extra columns on. The build fails if an output promises extra
  columns that a step inside has dropped, by grouping, by building new rows, or by sending only some columns to a strict
  input. Inside an output, `in rows from=` names the step that fills it.
- **C# names.** An input called `default-country` is `defaultCountry` in C#. Two that would get the same name are an
  error.
- **A strict input refuses extra columns when you connect it,** and offers to send only the ones it asks for. It never
  drops them silently.
- **The caller maps names that differ, and gets its own names back.** *ShipAddress* goes in as `Address` and comes out as
  *ShipAddress*, beside any *Address* the table already had. The caller can rename an added column too, so one table can
  use this Blueprint for two addresses. An extra column with the same name as an added one, ignoring case, is an error
  when you connect it and in every build. If one first appears at run time, [the added one wins, with a
  warning](platform-rows.md#schemas). Columns used only inside never clash.
- **Columns nobody uses later are dropped early.** Rune does not read them from a table. Your own SQL still returns all
  it selects, and a Stage keeps every column it is given, so a corrected graph can use one on retry.

**Where it fits.** A call is compiled into its caller, so it costs nothing extra and belongs to the caller's execution.
A Blueprint made only of row steps can also be dropped inside a Data Flow, where its rows stream. Any other fits
wherever a step does, and its rows go through Stages. Double-click opens it in place, with this caller's real values.

The declaration also states what streams, what is staged and what gets written, because those change the caller's
recovery. The editor and CI compare it with the last published version. For a Blueprint used only inside its own project,
that is the newest live release that you can see, otherwise main. The screen says which. They report these breaks:

- a new required input or column, or an input made strict
- a column it did not ask for before, because that may be personal data
- a removed or retyped output or column
- an added column that may clash with a caller's
- a moved Data Flow boundary, or a new destination

### Functions

A Function is a complete visual program that compiles to readable C#: variables, loops, recursion, events, error
handling, parallel work and your own types. [The Functions page](platform-functions.md) has the design. If starting
again from the top is acceptable, use a Function. If not, or if it waits days for someone, use a Graph, which saves
every step. Any public static C# method with supported types appears in the palette, and a Function can be turned into a
Script without breaking its callers.

### Expressions are C#

Filters, calculated columns and conditions are C#, with C# rules: the same compiler, IntelliSense, types and Functions
as the rest of Rune.

- **You choose the comparison.** `==` on text is case-sensitive. For anything else, say so, as in `string.Equals(a, b,
  StringComparison.OrdinalIgnoreCase)`.
- **Wide numbers need Rune's own type**, because .NET's `decimal` cannot hold `decimal(38)`.
- **C# runs on the worker, not in the database.** You can pin row steps to the database. Rune then writes
  the SQL, shows it, and uses it only where the result is proven the same. The first version does little of this but
  leaves room for more.

## Scripts

| Size | Where it lives | Needs the .NET SDK |
| --- | --- | --- |
| **Inline** | On one step, saved beside the graph as `load-orders.clean.cs` | No |
| **Project** | `.cs` files anywhere in the project, with pinned packages if needed | No |
| **Extension** | Its own project with tests, on the public [interfaces](platform-extensions.md) | No, unless you want to work on it outside Varia |

```csharp
public static class TaxRules
{
    [Pure]
    public static decimal Net(decimal gross, decimal rate) => gross / (1 + rate);
}
```

That file is enough to put a **Net** node in the palette. A Script can also transform rows, write rows out, or be a source
that yields batches. For writing rows out there is a small starter. A Script gets its connections from slots.

Extensions can add [much more](platform-extensions.md#what-is-an-extension). None runs inside the server, because the
server decides what runs and sees all history. They describe their settings and Varia draws the panel, so third-party
tools look built in and foreign code stays out of the app's windows.

### Where code runs

Built-in steps, your own code and extensions all run in the process that each execution has on its worker. .NET has no
sandbox inside a process, so **the worker pool is the real security boundary**: code on a worker can use whatever that
worker's account can. So Production and Development pools should have different accounts, and Rune warns if they share
one. In Production, an administrator [approves each
extension](platform-extensions.md#written-compiled-and-deployed-in-varia) by its hash, and approved means trusted.

### Debugging

Varia may not use Microsoft's debugger, and the open ones [lack features or are
new](platform-designer.md#which-debugger-for-c-lines). None offers general editing while paused, so
you [edit and run that step again](platform-designer.md#changing-code-while-paused).

1. **Inspect.** Open any execution, successful or not, on its own graph version: row counts, timings, memory, processor
   time and bytes moved, the plan chosen, and a reason for every step that failed, was skipped or was never reached.
2. **Replay.** Run the same bundle on a development worker against development connections, from a Stage or captured
   batch. To get a batch from Production, click a wire on **Run now** or **Retry** and ask for its first rows, [200 per
   step](platform-events.md#cleanup-and-size-limits) unless you change it. That needs *See row data*. You can pause on
   wires and Function nodes. For C# lines you attach [a C# debugger](platform-designer.md#which-debugger-for-c-lines).
   Production is untouched.
3. **Attach.** Debug a live remote execution, for people whose role allows debugging and who have *See row data* there.
   It holds locks and exposes the execution's secrets, so it has a time limit and an audit entry.

**Production blocks attach.** Each environment has a switch for remote debugging, and marking one as Production turns it
off. A worker set up for Production also has debugging switched off on its own machine. To allow it, an administrator
switches it on in both places.

Captures, Stages and previews are copies of production data, extra columns included. They are encrypted, [expire on
schedule](platform-events.md#cleanup-and-size-limits) and need the *See row data* right. A file or table where your graph
puts bad rows is your own. Rune does not encrypt it, clean it up or control who opens it, so choose its columns and its
folder with care. Moving a capture, Stage or preview to another environment counts as an export. You mark a column as
*masked* on its source, and an export replaces its values. The mark stays with the column through every Blueprint, as an
extra column too, and anything a step works out from a masked column is masked as well. Every screen shows such a value as
•••. People with *See row data* can uncover it, and on a server that is recorded.

## The engine

### From file to run

1. **Check** types, contracts, effects, permissions and unreachable steps.
2. **Build** a bundle holding graphs, compiled code with debug symbols, library contents and original sources, as a
   [signed list of parts](platform-servers.md#what-a-release-is), identified by the hash of that list. Workers never
   compile or restore packages for a bundle. Build steps in a deployment may run compilers, on a pool with no production
   identities. A release can use only a bundle that a [trusted builder](platform-servers.md#one-server-per-environment)
   made from source and signed. Otherwise the reviewer approves a source diff while the worker runs something else.
3. **Plan** each Data Flow: list the ways it could run, and drop any that would not give the declared result.
4. **Run** it, recording the choice and its reasons.

The view **Before you run** shows the identity, worker, drivers, network path and guarantee you will get. It works this
out from settings and past executions, without connecting. **Test connection** is a button: it signs in from the worker
you pick, reads the server's name and version, and signs out. For a folder or share, it lists the folder. It names the
account that was used. The designer can send an unsaved bundle to a development worker, which solves "my laptop cannot
reach that server".

### The fastest correct path

One source and one destination may have several plans: a single statement inside one server, a direct driver-to-driver
stream, or typed column batches with transforms. A plan qualifies only when every operation, type, collation and rounding
rule in it is on a list tested as equal. Rune ships that list per pair of types, so it also covers a table first seen at
run time. A pair that is not on it uses the plain stream. Every connector must pass the same public comparison tests. We
run them for ours, and your administrator runs them on a test database for anyone else's. Until then, a connector's faster
plan is only a choice on the step. Row steps move into the database only [when you pin
them](platform-rows.md#running-row-work-inside-the-database). Otherwise the engine picks by measured history, inside a
budget for memory, cores, connections and disk, and labels estimates as estimates. It chooses freely only between plans
that differ on the worker. A plan that changes locks, commits or triggers in your database is yours to choose on the step.
Rune adds no table hint, index or session setting that the step does not list.

- Column batches suit transforms, but SQL Server and PostgreSQL both load rows. A plain copy should skip the conversion
  where one connector owns both ends. What it costs between two connectors is still to be measured.
- **A load behaves like an ordinary `INSERT`:** constraints are checked, triggers fire and empty values stay empty.
  `SqlBulkCopy` does none of these unless told otherwise. Turning any of these off, a table lock, keeping identity
  values and the batch size are settings on the step. If an incoming column would fill an identity column, you must choose:
  keep its values, or leave the column out. Until then the load does not start, because `SqlBulkCopy` would give every row
  a new number without a word (tested). A merge whose key is an identity column must keep the values.
- **A batch is only a unit of sending.** A Data Flow commits its load once. A very large one can lock the table and grow
  the log, and the step says so.
- **A merge sends its rows** as ordinary values or as one JSON text. For a large load, merge from a staging table that
  your graph creates and fills. The step shows the exact SQL, locking hints included.
- **Each connector's page says** what it reads, what the service itself keeps for a while, how it merges, and whether it
  can say what became of a lost commit. If a BigQuery load needs a dataset, a bucket or a staging table, you name it or
  your graph creates it.
- `SqlBulkCopy` is the first writer, though it still wastes work on ordinary values. Microsoft's open-source Rust driver
  is the candidate for a faster one, but its first release was in September 2026.
- Microsoft's SQL Server driver includes one closed file on Windows (`SNI.dll`). Keep it in the connector, outside the
  core, as one documented exception.
- DuckDB (MIT) is the best embedded choice for large sorts, joins and file formats, behind an interface.
- Each connector pair needs a report of anything it would lose, such as `datetime2(7)` precision, before you run it.
- TPC-DI, the neutral ETL benchmark, has no published results. Rune has to publish its own against `bcp`, SSIS fast load
  and `INSERT ... SELECT`, at equal recovery guarantees.

A Data Flow uses one reader. For a load too big for that, [loop over parts of
it](platform-containers.md#loops-for-big-and-wide-work), on as many workers as you have.

### Surviving failure

[Its page](platform-recovery.md) has the design. Before each commit, the worker asks the server for permission, and the
server saves it. A lost worker without permission can never commit. If permission was given and the answer was lost, the
result is **Unknown**, and what you chose on that step decides: ask a person, run it again, or use a check you wrote.

### Executions and retry

[Their page](platform-executions.md) has the design. An **execution** is one start of a graph. A retry is
a new one that keeps what the failed one had finished, unless you choose to run from the top.

## Rune Operation

### Deploying

- An **environment** (Dev, Test, Production) fills the project's slots (connections and targets), parameter values and
  worker pools.
- Moving to the next environment uses the same release under the same number, even [on another
  server](platform-servers.md#one-server-per-environment). The receiving environment adds its own settings and its own
  approval. Executions stay on the release they started with. Jobs are not part of a release. The deploy screen names any
  job that the new release would break.
- The deploy screen shows the graph diff, settings diff, contract breaks, fixture results and empty slots before the
  button is enabled.
- Rollback makes an [earlier release](platform-servers.md#deploying-and-who-may) live again. Settings and passwords stay
  as they are now, and the screen lists the settings that have changed since. No deploy or rollback changes a job by
  itself. Rollback cannot unsend an email, remove loaded rows or undo what an installer did, and the screen says so.
- [Changing a setting](platform-servers.md#changing-a-setting) needs no release. A plain value counts from the next start,
  and a connection or an [address](platform-servers.md#which-values-are-addresses) after one approval.
- PostgreSQL keeps each release for as long as an execution of it can still be shown, so runs, rollback and export all
  work while Git is offline. An export is a complete project.

### Jobs and events

When work runs is set in the control plane, not in the graph, as with SQL Server Agent. [The jobs
page](platform-events.md) has the design. A **job** runs one graph when any of its **events** happens, one execution at a
time. The project owns the graph, in Git. [The Varia Server owns](platform-servers.md#who-owns-what) jobs, events and
environments.

A schedule can carry a **data window** ("this one covers 20 December"), which the graph reads as its start and end.
Backfill then means picking windows on a calendar, which shows each one as loaded, partly loaded or missing. A partly
loaded window can be retried or started fresh. Rune warns before starting a window that it has already loaded, by its
own history, unless its loads merge by key or replace the window.

### Machines and deployments

Rune can stand in for Ansible and for deployment tools. Your logic stays on the worker, which opens one
connection per host. Steps check before they change anything, so you approve a real preview, and rollouts go in batches
with the health checks you draw. Existing playbooks run as steps. [Its page](platform-automation.md) has the design.

### Growing

Start on a laptop, then move to a first server: one host with the server, a separate worker process and PostgreSQL.
After that, add only what is short, in any order.

| You see | Add |
| --- | --- |
| Executions waiting while workers are busy, or a source only one network can reach | A worker or a new pool |
| The database host short of memory or disk | PostgreSQL on its own host, S3-compatible storage |
| A need to upgrade without downtime, or survive losing a server | [A pair of servers](platform-servers.md#what-the-production-pair-needs), a small third machine to vote, and file storage that both can reach |
| A need to survive losing the database | Synchronously replicated or managed PostgreSQL |

- **The product says which row you are on.** A capacity page names the measured bottleneck and walks you through the
  fix.
- **Workers call out to the server and never touch PostgreSQL**, even on the first server, so a second worker is one
  copied command. The command carries a single-use token that expires, and any worker can be revoked.
- **Setup is not finished** until a backup has left the machine and been test-restored.
- **Stage data goes to shared storage**, at first a folder on the server that workers reach through the server. A restart
  point on a worker's own disk would die with it. The folder has a [size
  limit](platform-events.md#cleanup-and-size-limits), so that it cannot fill the disk PostgreSQL uses. Close to the limit
  an alert opens, and steps that write a Stage wait.
- **Upgrading Rune never changes a release.** Bundles record their engine's main version, and workers keep main versions
  side by side, so an execution waiting three days for approval finishes on the one it started with. The server page
  shows what uses each version, and removes one only when nothing does.

The laptop needs one compromise: SQLite instead of PostgreSQL, behind the same store tests, with no unattended
schedules. It still runs a separate worker process, so the engine is the same. Wanting schedules on a laptop means
installing the first server there.

### Secrets

**Prefer no secret.** Windows service accounts, Kerberos and managed identities leave no password to steal. Each
connection is marked *no secret*, *short-lived*, *stored password* or *outside vault*. Graphs and history refer to a
secret by name, so changing it needs no new release.

A password that must be stored is encrypted with one **server key**, which is never in the database or a backup. [The
secrets page](platform-secrets.md) has the design, and says what it does not protect against.

## Tests, change capture and trust

1. **Tests as files.** A fixture holds input rows, expected rows and expected failures, in `give` and `expect` blocks.
   `rune test finance/` runs them in the same worker as the designer, with the same names and words. It runs on the
   canvas, in CI and before a deployment. It replaces every source and destination with its own sample. Other steps that
   would act outside do not run, and are listed as not tested.
2. **Change capture and streaming.** Support change capture as repeated bounded runs, where the database already has it
   switched on. Switching it on, or making or moving a replication slot, is a step you draw or your DBA's work. Always-on
   streams come later, as [jobs that run like a service](platform-workers.md#later-jobs-that-run-like-a-service).
3. **Opening someone's project is a risk.** C# tooling can execute project code. An untrusted repository opens in a
   restricted mode, as in SSIS Studio. You can still look at its Git history, because Varia reads that without running
   Git's hooks. Commit, pull and changing branch wait. Varia asks again when a pull, a merge or another branch brings
   rules, packages or extensions that differ from what you allowed.

## SSIS and Rune

SQL Server 2025 supports SSIS into 2036, so nobody is forced to move. Rune has to win by being better.

Each part of a package gets one of four answers before anyone commits: **converted**, **assisted** (a draft that a person
finishes, which includes most scripts), **hosted as is**, or **unsupported**. A package with many hosted parts is better
kept whole. Conversion is one way, keeps the original, and is accepted by running both and comparing the rows. You pick a
separate target for each and start both yourself.

SSIS Studio already contains a cross-platform .NET engine that must match Microsoft's behaviour. It stays
separate, because matching SSIS's types and expressions would drag those rules into Rune. The importer depends on Rune,
never the reverse.

## What it means for the current code

- Rune needs its own host process, installed and updated separately. Today's sidecar stops with the app, and a desktop
  update ends whatever still runs from its folder.
- Script builds, Git and trust for SSIS live in the desktop app's TypeScript. Rune's equivalents must be .NET, or the
  command line and server cannot use them.
- Reuse as is: the canvas host, theme, icons, commands, settings, docking and results grid.
- Reuse after removing SSIS types: the canvas renderer, C# language service, and batch and spill code.
- There is no debugger, scheduler, server secret store or PostgreSQL code today.

## Build order

Each stage ends with something you can use, and a **gate**: tests that could prove the design wrong. The next stage does
not start until the gate passes. A failed gate means changing the design, not moving the gate. The tasks
of stages 0 and 1a are in the [build plan](platform-build-plan.md).

| Stage | You can | The gate |
| --- | --- | --- |
| **0. Prove the risky parts** | See throwaway prototypes: canvas, Function editor, debugger, SQL Server writer, For each as an [extension](platform-extensions.md), typed rows with extra columns, file merge, permission to commit, and saving a password from [a real Mac](platform-secrets.md#windows-linux-and-mac) | Each has a written answer: keep, change or drop. The tests are [below the table](#the-gate-of-stage-0) |
| **1a. One graph, one laptop** | Draw `load-orders`, with Derive and Split steps in place of its Blueprint and Function, and without its mail. That needs SQL Server, delimited files, Stage, Sequence with *one transaction*, For each, Catch and Finally. Run it in a local worker process, kill it, resume it. [Try the first 200 rows](platform-designer.md#row-previews-while-designing) up to any step | After a kill, a lost reply or a stalled old worker at every commit point, a merge, a replaced window and a full reload equal one clean run. So do a plain insert and a procedure that commits by itself, or they say Unknown, which is allowed only if permission was given and no result came back, or if the SQL ended Rune's transaction. A [value saved in the load's transaction](platform-executions.md#keeping-a-value-between-executions) always agrees with the rows, even when an old commit arrives late. In source and target, only what a step changed is different. If the target [was restored since the load](platform-executions.md#was-the-target-restored), a retry asks a person, on every version of SQL Server that Varia supports |
| **1b. The other tools for SQL Server** | Use the other [row steps](platform-rows.md#the-everyday-row-steps), If, Switch, For, While and End, [Keep one connection](platform-containers.md#keep-one-connection), several worker processes, [Create table](platform-rows.md#create-a-table), [Read changes](platform-rows.md#reading-changes-from-sql-server), and [Check table and Compare](platform-checks.md). Copy, move and delete [files](platform-files.md#file-steps), and make folders, on disks and shares. Pause and look at values | A For each over months, on four worker processes while two are killed, loads the same rows as a clean run. A plain copy is within an agreed margin of tuned `bcp`. The connector interface also works with one slow ODBC driver. The containers, row steps and both connectors are extensions, and pass [both tests](platform-extensions.md#how-varia-uses-it-itself) that others must pass |
| **2. Blueprints and Scripts** | Call graphs and Blueprints, use Scripts and libraries, with breakpoints in their C#. Diff and merge, test graphs with sample files, check [your own rules](platform-designer.md#your-own-rules) | An execution killed inside a called graph picks up there. Two branches change one graph and merge |
| **3a. First server** | Install, sign in, give a release [its number](platform-servers.md#one-number-everywhere), deploy with approval, [change a connection](platform-servers.md#changing-a-setting) with one approval, run jobs from schedules, store secrets with [one key](platform-secrets.md#one-key), be alerted by mail or webhook, work through [What needs you](platform-events.md#what-needs-you), see [trends and loads](platform-operating.md#charts-late-tables-and-being-told) and save them to a file, send mail and start another job from a graph, read logs and the audit record, use the command line, back up, restore, upgrade. Add workers and pools, and let a worker watch the server. Daily totals of use per project are saved from here on. Password sources are extensions | A stolen database and backup give up no password without the key. After the key is changed, every password still opens. When the server is killed or hangs, the watchdog on another machine says so within the time you set. Two people who build at the same moment get two numbers, also while the Git host is down, and a release has the same number and contents on two servers. Someone new gets from nothing to a scheduled run, and is told when it fails or never starts. One small server keeps 20 simulated workers, running pieces of 50 ms, busy at least 90% of the time. 500 short jobs due in the same second all start once, while a worker and one of two server processes are killed. A For each that the target can keep up with runs at least three times as fast on four workers as on one. A restored server starts in maintenance, starts nothing by itself, and lists every load that may have run since the backup, and every password that must be typed again |
| **3b. Functions** | Draw [Functions](platform-functions.md): values, variables, control flow, types, row components, breakpoints, tests, parallel loops, cleanup and dry run | A Function that counts rows, in a Data Flow inside a For each, survives a kill at any point. The total is right, or the item says Unknown. A Function that calls 50 test services is stopped halfway and cleans up, and its retry calls only the services not remembered as done |
| **3c. More ways in and out** | In this order: move files over SFTP, FTP and FTPS, run programs and SSIS packages. Start jobs from files, webhooks and RabbitMQ queues, let jobs [need other jobs](platform-events.md#jobs-that-need-other-jobs), [wait](platform-events.md#wait-partway-through-a-graph) partway, and use [calendars](platform-calendars.md). Import [Agent jobs](platform-agent.md). Connect to PostgreSQL, then to [web APIs](platform-web.md). Debug a remote execution. These steps, connectors and events, and Teams alerts, are extensions | An SSIS package runs once in a real SSISDB, although the worker that started it is killed. A file, a webhook that is sent twice, a message and a callback each count once while a server process is killed. Loads into PostgreSQL pass the gate of 1a. An imported Agent job gives the same rows as the original. A Production worker refuses a debugger |
| **4. Hosts and deployment** | A prototype of host steps with and without the runner comes first. Then the [list of machines](platform-targets.md), host steps, rollouts, the runner, artifacts sent in by your own build system, steps that wait for approval. The host tools are extensions | No host attempt is treated as over while its command may still act. 100 hosts, which can be containers, take a rolling release while one loses its connection and one reboots. Each result is correct or honestly Unknown, and nothing is left on a host that no step put there. The [speed test](platform-automation.md#why-it-can-be-faster) against a tuned Ansible has been run, and its numbers are written down, good or bad |
| **5. High availability** | Guided setup for several servers and a replicated database, with a guide for a second site. Also a warning when a chain of jobs will miss its deadline, an archive of old history, and use per project | A worker, a server and the database are each killed under load, and every secret still opens |
| **6. Wider** | The finished [extension interfaces](platform-extensions.md), build pools for applications, SSIS conversion, BigQuery and then more connectors, and last the web version of Rune Operation | An extension written from the public interfaces and their documentation alone passes the test kit |

Sign-in, roles and audit belong in stage 3a, because they are hard to add later. The first server comes before Functions
so that real nightly loads run on it early. Until Functions arrive, you write such logic as a Script.

### The gate of stage 0

- **Panel:** the SQL Server write panel, made from a description only, works with the keyboard, opens without its
  extension, and is at least as quick and clear for three set tasks as the one in SSIS Studio.
- **Permission to commit** holds on real SQL Server and PostgreSQL, with stalled workers and a failover during a commit.
- **Stop:** cleanup still runs afterwards.
- **Shared connection:** a Script and the SQL Server connector, each loaded separately, can use one open connection and
  its transaction.
- **Canvas:** it works with 500 steps, with dragging in and out of nested containers, with a Data Flow in place and full
  size, and with the keyboard only.
- **Files:** each kind of edit to a 60-step graph changes only its own lines.
- **Quick changes:** after a change to one expression, the graph runs again within 2 seconds, compiler start included.
- **Extra columns:** one compiled row step takes two tables with different extra columns, and they come out with their
  types.
- **Extensions:** one compiles and loads on Windows, Linux and a Mac.
- **Speed:** the writer's speed is written down, as built-in code and as an extension.

## Evidence

Checked 2026-12-21. "Tested" means run on one machine for this proposal, so treat numbers as rough. Products reviewed:
Airflow, Dagster, Prefect, Temporal, Kestra, Windmill, n8n, NiFi, Hop and Azure Data Factory.

| Claim | Source |
| --- | --- |
| Features charged for or capped | [Kestra](https://kestra.io/pricing), [Windmill](https://www.windmill.dev/pricing), [Dagster](https://dagster.io/docs/deployment/dagster-plus), [n8n](https://docs.n8n.io/deploy/host-n8n/community-edition-features) |
| Microsoft's debugger licence | [Licensing note](https://github.com/dotnet/vscode-csharp/blob/main/docs/debugger/Microsoft-.NET-Core-Debugger-licensing-and-Microsoft-Visual-Studio-Code.md) |
| Open debuggers | [netcoredbg](https://github.com/Samsung/netcoredbg), [DNCDbg](https://github.com/viewizard/dncdbg), [SharpDbg](https://github.com/MattParkerDev/sharpdbg) |
| Post-quantum support in .NET | [Platform table](https://learn.microsoft.com/en-us/dotnet/standard/security/cross-platform-cryptography), [Windows announcement](https://techcommunity.microsoft.com/t5/microsoft-security-community/post-quantum-cryptography-apis-now-generally-available-on/ba-p/4469093) |
| `SqlBulkCopy`, table types and the Rust driver | [dotnet/SqlClient 353](https://github.com/dotnet/SqlClient/issues/353), [microsoft/mssql-rs](https://github.com/microsoft/mssql-rs), [what `SqlBulkCopy` skips by default](https://learn.microsoft.com/en-us/dotnet/api/microsoft.data.sqlclient.sqlbulkcopyoptions), [table types](https://learn.microsoft.com/en-us/sql/relational-databases/tables/use-table-valued-parameters-database-engine) |
| What a database can say about an old transaction | [PostgreSQL](https://www.postgresql.org/docs/current/functions-info.html), [SQL Server](https://learn.microsoft.com/en-us/sql/relational-databases/system-dynamic-management-views/sys-dm-tran-active-transactions-transact-sql). What happens at a failover is my own knowledge, not tested |
| TPC-DI | [tpc.org](https://www.tpc.org/tpcdi/) |
| SSIS containers, checkpoints and events | [Containers](https://learn.microsoft.com/en-us/sql/integration-services/control-flow/integration-services-containers), [checkpoints](https://learn.microsoft.com/en-us/sql/integration-services/packages/restart-packages-by-using-checkpoints), [event handlers](https://learn.microsoft.com/en-us/sql/integration-services/integration-services-ssis-event-handlers) |
| Visual function sizes | [Study of Unreal projects](https://arxiv.org/html/2612.06767v1) |
| How Ansible runs tasks | [Program flow](https://docs.ansible.com/ansible/latest/dev_guide/developing_program_flow_modules.html), [defaults](https://docs.ansible.com/ansible/latest/reference_appendices/config.html) |
| Native programs cannot load code | [Native AOT](https://learn.microsoft.com/en-us/dotnet/core/deploying/native-aot/) |
| Webhook rules | [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md), [GitHub](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries) |
| Unreal's pure functions run once per reader | [Epic documentation](https://dev.epicgames.com/documentation/en-us/unreal-engine/functions-in-unreal-engine) |
| Check with a marker, merge cases, two builds that ask Git for one number, extensions in process, layout movement, namespace clash, runner size, event kills on SQLite | Tested |
