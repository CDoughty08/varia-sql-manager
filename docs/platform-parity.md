# What is in and what is out

Part of the [platform proposal](platform-proposal.md). Status: every number has its decision, except those marked *Revisit*.

The features come from a comparison with SSIS and SQL Server Agent, Airflow, Ansible, Azure Data Factory, Informatica,
Control-M and a few similar tools. The question is only what the tools can do. Varia is a hobby project by one person, so
support, certification and change control are not goals.

Nothing is built. *Designed* means that a page says enough to build a first version. The numbers do not change.

| Decision | Meaning |
| --- | --- |
| **Designed** | In, and described |
| **Later** | Not in the first versions |
| **Extension** | Not built in. An extension can add it |
| **Users build it** | The tools are enough to draw it in a graph |
| **Revisit** | About governance, and too heavy for now. Not decided |
| **No** | Left out |

| Area | Designed | Later | Extension | Users build it | Revisit | No |
| --- | --- | --- | --- | --- | --- | --- |
| [Design and authoring](#design-and-authoring) | 16 | 4 | 0 | 0 | 0 | 3 |
| [Data movement and connectors](#data-movement-and-connectors) | 20 | 8 | 10 | 2 | 0 | 5 |
| [Control flow](#control-flow) | 19 | 0 | 1 | 0 | 0 | 1 |
| [Scheduling and events](#scheduling-and-events) | 13 | 5 | 2 | 1 | 0 | 2 |
| [Running and scale](#running-and-scale) | 13 | 6 | 1 | 0 | 0 | 2 |
| [Recovery](#recovery) | 12 | 1 | 0 | 0 | 0 | 0 |
| [Deployment and versioning](#deployment-and-versioning) | 16 | 7 | 0 | 0 | 0 | 4 |
| [Security](#security) | 16 | 4 | 2 | 0 | 0 | 3 |
| [Operations and monitoring](#operations-and-monitoring) | 17 | 7 | 1 | 0 | 0 | 4 |
| [Governance](#governance) | 7 | 0 | 3 | 0 | 8 | 8 |
| [Extensibility](#extensibility) | 4 | 1 | 2 | 0 | 0 | 4 |
| **All 265** | 153 | 43 | 22 | 3 | 8 | 36 |

## What SSIS and Agent have that is not designed

| No. | Feature | Decision | Note |
| --- | --- | --- | --- |
| 31 | Any database that has an ODBC or OLE DB driver | Later | Test the connector interface against a slow ODBC driver in stage 1 |
| 50 | Pivot, unpivot, row numbers, ranking and running totals as ready steps | Later | Pivot and unpivot first, and write the rest in the source query |
| 148 | Convert SSIS packages into graphs, with a report of what will not convert | Later | In stage 6. Write the list of what converts first |
| 37 | Keep history of changed rows in a dimension, with guided setup | Extension | Perhaps later |
| 44 | Excel workbooks | Extension | For later |
| 72 | Ready-made Analysis Services processing and database maintenance tasks | Extension | For Analysis Services. Offer maintenance as T-SQL templates |
| 98 | Start a job on a SQL Server error or performance condition | Extension | Built by us, because Agent users expect it |
| 93 | Run one job against many SQL Servers, with a result for each | Users build it | No special kind of job |
| 233 | Data profiling: patterns, empty values and value spread | Revisit | It fits SQL Workbench as well as Rune, because it only reads |
| 5 | Copy wizard: answer a few questions, get a working copy | No | Users can build this with the tools. Perhaps much later |
| 73 | One transaction across several servers (MSDTC) | No | Say so by name and suggest a staging table and merge |
| 123 | A hosted version, with nothing to install | No | You install it yourself |

## Design and authoring

| No. | Feature | Decision | What the pages say | Note |
| --- | --- | --- | --- | --- |
| 1 | Host groups with their own values per group and host | Designed | Each environment has one list of machines, with groups and typed values. The closest value wins, and two groups that disagree are an error. [Targets](platform-targets.md) | |
| 3 | Fill in configuration files from a template with each host's values | Designed | A template is the real file with C# in it. A missing value is an error, and values are escaped for the file's format. [Templates](platform-config.md#fill-a-template) | |
| 7 | Company rules checked on every graph and job | Designed | [Your own rules](platform-designer.md#your-own-rules) are C# methods, run in the designer, in rune check, in the build and when a job is saved | A few rules ship as files to copy |
| 9 | See sample rows at every step while designing | Designed | Try with 200 rows runs a Data Flow up to any step and shows its rows, without writing. [How](platform-designer.md#row-previews-while-designing) | A sort or total knows only those 200 rows |
| 10 | Copy hundreds of tables from a list, each with different columns | Designed | A graph loops over a typed list of tables, and each Data Flow reads its columns when it runs. [Example](platform-rows.md#copy-hundreds-of-tables-from-a-list) | Ships as a sample made only from public parts |
| 12 | Read facts from each host and use them in conditions | Designed | A step reads a short typed list of facts, and conditions use it. Your own facts are steps too. [Facts](platform-access.md#facts-about-a-host) | |
| 14 | Draw work on a visual designer, with success, failure and always paths | Designed | One canvas holds steps, containers and Data Flows, with keyboard and undo. [Notes](platform-designer.md#notes) are bubbles on a node, kept as comments in the file | |
| 15 | Variables, parameters and expressions in conditions, columns and settings | Designed | Any setting can be fixed, a variable or C#, shown the same way everywhere. [Settings](platform-designer.md#settings-that-are-not-fixed) | |
| 16 | Debug with breakpoints and look at rows on a path | Designed | Pause, look, change a value, edit code and run the step again. [Debugging](platform-designer.md#debugging) | C# lines need your own editor attached at first |
| 17 | Keep work as readable text files in Git | Designed | Graphs are text, one statement per line, with compare, merge and check tools. Jobs live on the server and can be exported to Git | |
| 18 | Build, run and test everything on a laptop | Designed | A laptop runs the same engine as Production, with a local worker and no server. Schedules need a server | |
| 19 | Run one graph many times with different values | Designed | A graph loops over a list of databases, with a result for each. [Example](platform-containers.md) | Jobs do not loop |
| 20 | Canvas and text side by side, always matching | Designed | Graph and text open together. An edit on the canvas changes only the lines it needs | |
| 21 | Reusable parts: call one graph or piece of logic from another | Designed | A graph can call another graph, a Blueprint or a Function. All of it runs in the same execution | |
| 22 | Automatic tests with sample rows and expected rows | Designed | A test file holds input rows, expected rows and expected failures. It runs on the canvas, in a build and before a deployment | Pretend answers for steps that act outside, such as mail or a web call. Those steps are skipped and listed as not tested |
| 23 | Start by hand with a form for the values | Designed | Run now shows the values first. Parameters have types, and a graph can limit which values it accepts | |
| 2 | Find hosts automatically from a cloud, VMware or a company list | Later | A [list of targets](platform-targets.md#lists-that-fill-themselves) can fill itself from a query or your own Function. It is fixed at the start, and a sharp drop stops the start | Clouds and VMware as extensions |
| 6 | AI assistant that drafts, explains and repairs work | Later | | The text format and rune check already suit it |
| 11 | Gallery of ready-made starting graphs | Later | A few templates are promised, such as load beside a live table and swap. No list, format or gallery | Begin with a folder of sample graphs |
| 13 | Check host work for mistakes and test it on throwaway machines | Later | Host steps can preview changes, and rune check finds errors in graphs. Nothing covers testing on temporary machines | A guide using containers or virtual machines is enough at first |
| 4 | Simple request forms for people who never open the tool | No | Nothing. The planned web version, which comes last, is for operators who watch, stop and retry | Users who want a form make one themselves and start the job with a webhook or another event |
| 5 | Copy wizard: answer a few questions, get a working copy | No | Nothing. The only short forms make a job from one SQL script or one program | Users can build this with the tools. Perhaps much later |
| 8 | Work out the run order from the SQL itself | No | Nothing. You draw the order with wires, or say which jobs a job needs | The graph gives the order. dbt could be an extension, or get first class support later |

## Data movement and connectors

| No. | Feature | Decision | What the pages say | Note |
| --- | --- | --- | --- | --- |
| 24 | Text files: delimited and fixed width, encodings, quotes and column types | Designed | Delimited and fixed width, types taken from the whole file, error rows with line number and raw text. [Text files](platform-files.md#text-files) | |
| 26 | Call web APIs, with paging, sign-in and rate limits | Designed | One step for a single call and one source that reads all pages, with guards against endless loops. [Web APIs](platform-web.md) | A destination that sends rows, and signing in through a browser, come later |
| 27 | Everyday row steps: lookup, join, union, sort, aggregate, split, derived columns | Designed | Ready steps, with memory limits, nulls and text rules written down. [Row steps](platform-rows.md#the-everyday-row-steps) | |
| 28 | Apply inserts, updates and deletes from the source to the target | Designed | Each row can carry a change mark, and a destination applies it. [Marks](platform-rows.md#marking-inserts-updates-and-deletes) | |
| 29 | Ready host steps: files, packages, services, users, registry, archives | Designed | Thirteen steps for the first version, each with what you fill in, what proves it is done and what can go wrong. [Host steps](platform-host-steps.md) | Firewall rules, certificates, environment variables and winget come later |
| 35 | Compare two tables and list missing or different rows | Designed | A [Compare](platform-checks.md#compare) step with your key, tolerances and columns to ignore | Between two SQL Servers, fetching only the parts that differ comes as a second step |
| 36 | Copy, move and delete files around a load | Designed | List, copy, move, rename, delete and zip, each safe to repeat after a crash. [File steps](platform-files.md#file-steps) | |
| 39 | Read SQL Server change tracking and change data capture (CDC) | Designed | A step reads change tracking or CDC. [Changes](platform-rows.md#reading-changes-from-sql-server) | |
| 40 | First full copy, then only changes, without a gap between | Designed | Note the position, copy, then apply changes, as visible steps. [Template](platform-rows.md#first-everything-then-only-changes) | |
| 45 | Turn XML and nested JSON into rows | Designed | You pick fields and lists by path. Each list becomes an output that carries its parent's key. [Nested data](platform-web.md#from-nested-to-rows) | Leave logs to Scripts |
| 48 | Fetch and send files over SFTP, FTP and FTPS | Designed | SFTP, FTP and FTPS work with every file step. [File stores](platform-files.md#sftp-ftp-and-file-stores) | FTPS needs a test against real servers |
| 52 | Ready checks on data: unique, in range, fresh, enough rows | Designed | One [Check table](platform-checks.md#check-table) step with a list of rules. Each rule fails or warns | Leave scores and dashboards to extensions |
| 57 | Create the target table automatically from the source | Designed | A button drafts the table, and a step can create it while a graph runs. [Create a table](platform-rows.md#create-a-table) | |
| 61 | Read from SQL Server and load it fast | Designed | A load acts like an ordinary INSERT. Locks, triggers, constraints, identity values and batch size are visible settings, and merge is included | |
| 63 | Load only new rows, using a remembered bookmark | Designed | The graph reads how far it got and saves it after the load, best in the same transaction. [How](platform-executions.md#keeping-a-value-between-executions) | |
| 64 | Send bad rows down their own path, with the reason | Designed | Row steps have an error port with the row, column, reason and counts. Stop at any limit you write | |
| 65 | Manage Linux hosts over SSH with nothing installed on them | Designed | Steps use only SSH and the host's own shell. An optional small helper program should be faster, but that is not measured | [Keys, sudo and jump hosts](platform-access.md) are described. Real SSH servers are not tested yet |
| 66 | Manage Windows hosts remotely | Designed | A Windows worker uses PowerShell remoting with Kerberos, the domain sign-in. Any worker can use SSH | Windows hosts outside a domain and without SSH. Only the installed helper service would reach them |
| 67 | Cope with columns that appear, vanish or change type | Designed | Strict, lax or programmatic, for each source and destination. [Schemas](platform-rows.md#schemas) | |
| 68 | Load parent tables before child tables in one flow | Designed | Two targets on the same database connection can commit together, in the order you list them | |
| 25 | Parquet, JSON, Avro and ORC files | Later | JSON, JSON lines and XML are [described](platform-web.md#from-nested-to-rows), and Parquet is sketched. Avro and ORC are not named | Parquet next. A column never holds a list: it becomes rows of its own or JSON text |
| 31 | Any database that has an ODBC or OLE DB driver | Later | The first five connectors are SQL Server, files, PostgreSQL, web APIs and BigQuery. Nothing general for ODBC | Test the connector interface against a slow ODBC driver in stage 1 |
| 32 | Own connectors for Oracle, MySQL, Db2, Snowflake and Teradata | Later | Not named on the design pages. After the first five, stage 6 says only more connectors | One at a time by demand; ODBC covers them first |
| 33 | Read and write cloud storage: S3, Azure Blob, Google | Later | Every file step works on a file store, and cloud stores come later. How S3 differs is [noted](platform-files.md#sftp-ftp-and-file-stores) | As file store extensions |
| 38 | Run the row work inside the database instead of on the worker | Later | The structure for it is planned from the first version. [How](platform-rows.md#running-row-work-inside-the-database) | Steps move into the database when you pin them |
| 41 | Load cloud warehouses by their fast route, through staging files | Later | BigQuery is a planned connector. If a load needs a staging place, you name it. No load method is described | BigQuery first. Files in cloud storage are needed too |
| 50 | Pivot, unpivot, row numbers, ranking and running totals as ready steps | Later | None is named as a step. A Function can keep values across rows, so running totals and similar can be drawn | Pivot and unpivot first, and write the rest in the source query |
| 56 | Always-on reading of message streams such as Kafka | Later | The design leaves room for [jobs that run like a service](platform-workers.md#later-jobs-that-run-like-a-service) | |
| 30 | Create and change cloud servers and virtual machines | Extension | Own cloud steps are left out on purpose. Terraform, OpenTofu and Pulumi run as steps, using programs you install | Terraform and similar programs run as steps |
| 34 | Start, follow and stop jobs in Databricks, Snowflake and similar | Extension | An extension of the kind [watched work](platform-extensions.md#what-is-an-extension) starts the job, saves its id, looks at it and stops it | The SSIS package step is the first one |
| 37 | Keep history of changed rows in a dimension, with guided setup | Extension | Expiring the old row and inserting the new one in one transaction is mentioned. No step or template | Perhaps later |
| 42 | Change things in Kubernetes and OpenShift | Extension | Ready steps may come later, as an extension. The kubectl program can run as a step | |
| 44 | Excel workbooks | Extension | Planned as a file format, where you pick a sheet or range and errors name the cell. [Formats](platform-files.md#text-files) | For later |
| 46 | Connectors for business systems: Salesforce, Dynamics, SAP, ServiceNow, SharePoint | Extension | Not named. An extension could add them | List publicly who looks after each one |
| 47 | Large catalogue of ready connectors that somebody maintains | Extension | Five connectors are planned, then extensions. No list and no plan for who maintains them | Design the interface well now and let the catalogue grow |
| 49 | Zip files, PGP encryption, resumed transfers and AS2 | Extension | Zip, unzip and resumed transfers are [described](platform-files.md#file-steps). PGP and AS2 are not | PGP first, AS2 only if somebody asks |
| 51 | Run dbt projects and see each model as a step | Extension | Nothing specific. The run-a-process step could start dbt as one closed box | Run-a-process is enough at first |
| 53 | Large library of ready host content from vendors | Extension | Extensions can add host tools, and existing Ansible playbooks can run as steps | Running existing playbooks covers much of this |
| 43 | Ship database changes together with the application | Users build it | | Users who need it put the steps in their own graph, in the order they want |
| 62 | Load a very large table in parallel parts | Users build it | Draw a loop over ranges, months or files. The items spread over workers | No built-in splitting |
| 54 | Connectors that a vendor keeps working and that alter your tables | No | No vendor stands behind a connector. A step you placed can create a table or add new columns to it, if you choose that | See 57 and 67 |
| 55 | Always-on copy of a whole database, within seconds | No | Left out for now, on purpose. Repeated short runs are offered instead | Use replication, an availability group, or frequent short runs |
| 58 | Reshape very large data on a Spark cluster | No | Left out on purpose. The pages say to use the database or Spark for joins across workers | Start a Spark job from a step instead |
| 59 | Configure network switches, routers and firewalls | No | Left out on purpose, together with bare-metal setup. An existing playbook can still run as a step | Run an existing Ansible playbook as a step |
| 60 | File drop site where outside partners have their own accounts | No | | Existing file transfer servers do this, and Rune reads the folder |

## Control flow

| No. | Feature | Decision | What the pages say | Note |
| --- | --- | --- | --- | --- |
| 69 | Ready-made loops over files, query rows and database objects | Designed | Any typed list in a variable can feed a loop: files, query rows, tables. [Lists](platform-files.md#lists-and-loops) | |
| 70 | Run a program or PowerShell script, using its exit code and output | Designed | Arguments as a list, success codes, output, time limit, Stop. [Programs](platform-files.md#run-a-program-or-powershell) | |
| 71 | Wait for a file or a time partway through a graph | Designed | One Wait step for a time, a file, a table row, a queue or a callback, with a limit. Only looking uses a worker. [Wait](platform-events.md#wait-partway-through-a-graph) | In stage 3 |
| 74 | Order between steps: on success, failure or either way, with conditions | Designed | Wires run the next step on success, failure or either way. If and Switch choose a path. Unconnected steps run at the same time | A step that starts when any one of several earlier steps is done, like the dotted OR arrows in SSIS |
| 75 | Sequence, For, While, For each, If and Switch containers that nest | Designed | They work like SSIS containers and nest to any depth. Any of them can be switched off or run alone while designing | |
| 76 | Run loop items in parallel, with the list decided at run time | Designed | For each saves its list when it starts and can run several items at once. A retry skips the items that finished | |
| 77 | Catch errors, and clean-up steps that always run | Designed | A container can have a Catch lane for errors and a Finally lane that runs after success, failure or Stop | The other SSIS event handlers, such as OnWarning, OnPreExecute, OnProgress and OnVariableValueChanged |
| 78 | Several steps in one database transaction | Designed | A Sequence can be marked one transaction when everything it changes uses one database connection. All steps commit, or none do | To share a connection without a transaction, see [keep one connection](platform-containers.md#keep-one-connection) |
| 79 | Run SQL statements and stored procedures as a step | Designed | Your SQL runs as you wrote it, except that `GO` splits batches and *Stop at the first error* is on at first. [Your own SQL](platform-recovery.md#your-own-sql). [Output values and rows](platform-files.md#lists-and-loops) are typed | |
| 80 | Pause for a person's approval | Designed | The step names the role or people who may answer, has its own time limit, and uses no worker while waiting | Extra fields on the answer, such as a reason or a chosen date. The step itself arrives only in stage 4 |
| 81 | Update servers in batches, with health checks and failure limits | Designed | Batches such as 1, then 10%, then the rest. Your health check runs between them, and too many failures stop it | |
| 82 | Preview what would change on a machine before changing it | Designed | Steps check, apply and verify. Running only the checks shows the differences to approve, or reports on a schedule what has changed | A preview for plain commands, unless you write the check yourself |
| 83 | Parameters and variables, including values kept between executions | Designed | Variables last for one execution and its retries. A graph saves a value with a step if it must last longer | |
| 84 | Pass results from one step to the next | Designed | Steps pass out typed results. How large one may be is your setting | |
| 85 | Long waits that tie up no worker | Designed | A graph waiting for an answer or a time is saved and uses no worker, even for days | A Function that waits stays in memory, so long waits belong in a graph |
| 86 | Pause until an outside system calls back | Designed | A wait step makes its own key and callback address to send with the outside job. Early callbacks count | |
| 87 | Start another graph, and wait for it or not | Designed | A called graph runs inline, as part of the same execution. **Start job** starts another job and carries on. [Start job](platform-events.md#start-a-job-from-a-graph) | |
| 88 | Restart a service only if its configuration changed | Designed | Rune remembers that a restart is owed until it succeeds, even across executions. Ansible can lose this after a crash | |
| 89 | Remote commands that survive a lost connection, and reboots | Designed | A step can run a command as a temporary service on the host. A reboot step waits for the host to return | But surviving a disconnect on Windows is not tested yet |
| 72 | Ready-made Analysis Services processing and database maintenance tasks | Extension | Nothing by name. Backups and index work can be your own T-SQL in a SQL step. Processing a cube needs a Script or extension | For Analysis Services. Offer maintenance as T-SQL templates |
| 73 | One transaction across several servers (MSDTC) | No | A transaction is limited to one database connection. MSDTC is not named, so the refusal is only implied | Say so by name and suggest a staging table and merge |

## Scheduling and events

| No. | Feature | Decision | What the pages say | Note |
| --- | --- | --- | --- | --- |
| 90 | Business calendars: working days, month end, fiscal periods | Designed | Working days, days off, moved starts, nth working day, and fiscal months or weeks, for schedules and in C#. [Calendars](platform-calendars.md) | In stage 3. Varia ships no holidays. You import them |
| 97 | Start when a file lands in cloud storage or on SFTP | Designed | The file event looks in a folder on a share, SFTP, FTP or FTPS. [Events](platform-events.md#events) | Cloud storage follows with its file store, see 33 |
| 102 | Recurring and one-time schedules, with time zones and clock changes | Designed | Readable rules or cron text (a short schedule code), with a time zone. Next runs are previewed, including days when clocks change | Two Agent choices few people use: start when Agent starts, and start when the CPU is idle |
| 103 | Choose what happens when a job is busy or missed its start | Designed | Busy: skip, wait, keep only the latest, or cancel the running one. Missed starts are a separate choice | |
| 104 | Start when a file arrives in a folder | Designed | The file event waits until the file stops growing, then hands over path, size and time. It never moves or marks files | |
| 105 | Start from another system through a webhook (a web call) | Designed | Each webhook has its own address, checks the sender's signature, saves the event, then answers. With one job, the answer can hold the result | The small receiver for servers closed to the internet comes later. Until then you open one path in your own proxy |
| 106 | Jobs that wait until other jobs have succeeded | Designed | A job lists the jobs it needs. The page works out which execution counts and has rules for late, failed and repaired jobs | |
| 107 | One schedule shared by many jobs | Designed | Works like a shared schedule in SQL Server Agent. Saving a change lists the affected jobs and offers Only this job | |
| 108 | Alerts when a job is late, never started or runs too long | Designed | Not-after and finish-by times, longer than usual, and an alert when something that should have started did not | An early warning that a whole chain of jobs will miss its deadline |
| 109 | Disable a job while its running work finishes | Designed | Jobs and events each have a switch, as in Agent, with a reason and an end date. Running work carries on | |
| 110 | Blackout periods when nothing starts | Designed | Maintenance covers a whole environment, now or for a booked window. Held starts then follow their own rules. A person's Run now still works | A blackout that repeats, such as every Sunday night, or that covers only some jobs |
| 111 | Schedules with a data window, and loading past days again | Designed | Each start can cover a period, such as one day. A calendar shows each as loaded, partly loaded or missing | Several past days at once. They load one at a time, so a year of daily loads is slow |
| 112 | Release automatically after a merge or new build | Designed | Development and Test accept a builder's signature, so a merge goes live alone. Production needs a person unless administrators switch it off | |
| 91 | New machines get the current release by themselves | Later | Nothing. A target list can come from a query or cloud API, but a new machine in it starts nothing | Add a "new machine in list" event after stage 4 |
| 94 | Rules that act by themselves, such as cancel or pause on trouble | Later | An alert opening is an event, so a job can respond to it. No step that acts on Rune itself is described | Add steps that stop executions and disable jobs |
| 95 | Combine, filter and slow down events before starting a job | Later | Short conditions such as "path ends with .csv", and groups such as all of these for the same day | A simple "at most once per" limit comes first |
| 96 | Forecast a coming day and try out changes first | Later | A timeline shows what will run and what did. Saving a schedule checks the coming year for jobs that need others | Once there is history to predict from |
| 101 | Process every message the moment it arrives, without stopping | Later | See 56 | |
| 92 | Start from message queues such as Kafka, Service Bus or SQS | Extension | RabbitMQ comes first. The rules for a queue event are described, with steps to take and complete messages. [Events](platform-events.md) | Kafka, Service Bus and SQS can follow through the same interface |
| 98 | Start a job on a SQL Server error or performance condition | Extension | Extensions can add kinds of event. A table event on a view of yours covers some cases | Built by us, because Agent users expect it |
| 93 | Run one job against many SQL Servers, with a result for each | Users build it | A graph loops over a list of connections, keeps going after a failure and shows a result for each | No special kind of job |
| 99 | Several executions of one job at the same time | No | A job runs one execution at a time, as in SQL Server Agent. Two configurations are two jobs, which can run together | |
| 100 | Jobs that wait for jobs on another Varia Server | No | Servers never talk to each other. A job can need other jobs only in its own environment | Document the webhook as the way round |

## Running and scale

| No. | Feature | Decision | What the pages say | Note |
| --- | --- | --- | --- | --- |
| 113 | Full command line: start, stop, deploy, read status, wait for the result | Designed | Start, wait, stop, status, retry and deploy, with exit codes like those of dtexec. [Command line](platform-operating.md#command-line) | |
| 121 | Run existing SSIS packages | Designed | An extension starts the package through SSISDB and watches it, also after a worker dies. [SSIS packages](platform-files.md#run-an-ssis-package) | Tested against a real SSISDB: not yet |
| 122 | Run only on chosen machines, or only part of a graph | Designed | Run now lets you tick targets, type names or groups, or take those that are not done. [Run only on some](platform-targets.md#run-only-on-some). Part of a graph can be run again too | |
| 125 | Fast loading in memory with parallel work | Designed | Rune picks the fastest plan that gives the right result, within a memory budget. Loops load large tables in parts | Proof. No speed is measured yet, and stage 1 must come within an agreed margin of tuned bcp |
| 126 | Spread work over many machines, arranged in groups | Designed | Workers are grouped in pools by account, network and system. If one dies, others take over its work. One load can use several | |
| 127 | Run work inside a remote or private network | Designed | Workers call the server, never the other way, so they need no open port. One graph can use workers in several networks | A relay for sites whose workers cannot reach the server directly |
| 128 | One execution over hundreds of machines at once | Designed | Loop items spread over many workers, and For each target handles batches of hosts | But hundreds of hosts are not tested yet |
| 129 | Keep running when a server fails (high availability) | Designed | Several server processes share one PostgreSQL and one file storage, so any can stop. Guided setup comes in stage 5 | You supply the replicated database and storage yourself |
| 130 | Shared limits across jobs, such as four loads per server | Designed | A limit counts across all jobs and workers. A limit of one keeps two jobs apart. If two executions block each other, one is failed | A lock that lets many readers in but only one writer |
| 131 | Deploy to machines behind a firewall that call out | Designed | For hosts that no worker can reach, a person installs the small runner program as a service that calls out | You update and remove that service yourself |
| 132 | Work on machines without installing anything on them | Designed | Uses SSH, or PowerShell remoting for Windows hosts. The optional runner program is off until you turn it on | [Jump hosts](platform-access.md#is-it-the-right-host) are tested only with a small test server |
| 133 | Every worker runs exactly the same tested code and libraries | Designed | One bundle holds compiled code and libraries under one hash. Workers never compile or download packages for it | Outside programs such as Terraform. You install those on each worker and keep the versions equal yourself |
| 134 | Workers that are added and removed as load changes | Designed | Rune publishes how many workers each pool needs, for Kubernetes or a cloud group to follow. Workers finish before stopping | Kubernetes or your cloud does the adding, not Rune |
| 114 | Standby site in another region | Later | Nothing on a second site. A replicated database and a safe start after a restore are described | Design the full backup first, then write a guide |
| 115 | Limits that change by time of day | Later | Nothing. Shared limits and turns between projects exist, but no page changes them by hour or date | A small addition: a schedule on a shared limit |
| 116 | Run a quick one-off command on many machines | Later | Nothing. A job can run a program, but only as a released graph and without a list of machines | Useful, but it needs strict rights in Production |
| 118 | Run a step in its own container, with set memory or GPU | Later | Nothing about a container for each step. A step can ask for memory, and Rune checks that a worker has it | A pool of suitable workers covers most needs |
| 120 | Priority for critical jobs | Later | One sentence: a job can have higher priority within its own project. Otherwise give it a pool of its own | A separate pool is a fair answer for now |
| 124 | Skip a step when its inputs have not changed | Later | Nothing. Remember keeps an answer only for a retry | |
| 119 | Start and follow container jobs in Kubernetes | Extension | Nothing ready. The kubectl program can run as a step | Using the same start, look and stop interface |
| 117 | Mainframe (z/OS) jobs | No | Nothing. Workers run on Windows, Linux or in a container | List it among the things left out |
| 123 | A hosted version, with nothing to install | No | | You install it yourself |

## Recovery

| No. | Feature | Decision | What the pages say | Note |
| --- | --- | --- | --- | --- |
| 135 | Back up and restore Varia Server itself | Designed | What is in the backup, in which order, and how to restore. [Backup](platform-operating.md#backup-and-restore) | |
| 137 | Skip a failed step on retry, or mark it as done | Designed | Skip or mark as done, with a reason. [Recovery](platform-operating.md#three-more-ways-to-recover) | |
| 138 | Wait between tries, such as one minute, then five | Designed | Type the waits, such as 1m, 5m, 15m. [Recovery](platform-operating.md#three-more-ways-to-recover) | |
| 139 | Rerun chosen steps of a run that succeeded | Designed | Pick steps of an execution that succeeded. A new execution runs them. [Recovery](platform-operating.md#three-more-ways-to-recover) | |
| 140 | Restart a failed run from where it stopped | Designed | A retry is a new execution that keeps finished steps, loop items, variables and saved rows. It can use the corrected graph | If the fix changes a step that already wrote data, you choose: keep what it wrote, or start from the top |
| 141 | Repeat only the loop items or machines that failed | Designed | For each saves its item list and each result. Copying 200 tables repeats only the ones that failed | |
| 142 | Automatic retries and time limits on steps and jobs | Designed | You set the number of retries on a step, a whole Data Flow or a job. Steps, containers and jobs have time limits | The wait between tries is a feature of its own here |
| 143 | Resume a half-finished table load | Designed | A load in a loop over parts repeats only the parts that are missing | |
| 144 | Load past dates again by picking them on a calendar | Designed | Pick days on a calendar that shows each as loaded, partly loaded or missing. They run after normal starts | Days run one at a time, so a year is slow. No such calendar for customers or regions |
| 145 | Operator controls at night: hold, release, stop, run now, skip | Designed | Disable a job or event until a set time, Run now, stop and Retry. A start waiting for another job has Start now and Skip | Marking a failed step as done is a feature of its own here |
| 146 | Put an earlier application version back on the machines | Designed | Run the rollout graph again with the earlier built file. That cannot undo what an installer did | Varia [keeps the last three installed versions](platform-builds.md#what-is-deleted), unless you change that |
| 147 | Remember progress between runs, such as the last row loaded | Designed | See 63 | |
| 136 | Carry on at a second site after losing the first | Later | A replicated or managed PostgreSQL is suggested, with guided setup in stage 5. No second site is described | Write a guide in stage 5, after the backup design |

## Deployment and versioning

| No. | Feature | Decision | What the pages say | Note |
| --- | --- | --- | --- | --- |
| 149 | Store built application files, and decide how long to keep them | Designed | Varia's build workers or your own build system send them in. Each night Varia deletes what nothing uses, and shows why the rest stays. [Built files](platform-builds.md) | Links to other stores: extensions |
| 151 | Import jobs from SQL Server Agent and other schedulers | Designed | [Agent jobs](platform-agent.md) become one graph each, and their schedules become events, after a report of what cannot move. The new jobs arrive disabled | In stage 3. Leave other schedulers to extensions |
| 152 | Install and update without internet access | Designed | [One signed download](platform-operating.md#install-and-update-without-internet) holds the server, workers and desktop apps. Workers update from the server | |
| 155 | One release for many customers, each with its own values | Designed | Customers are targets, like hosts, each with its own connection and values. Adding one needs no release. [Customers](platform-targets.md#one-release-for-many-customers) | A customer on a new database server needs a changed connection, and so an approval |
| 158 | Fill application settings files during deployment | Designed | A step changes only the named values in JSON, XML, ini and .env files, and keeps comments and layout. [Settings](platform-config.md#change-settings) | YAML and .properties later |
| 164 | Deploy a whole project, keep versions and roll back | Designed | You deploy the project, and only changed parts are sent. A release has one number on every server. [Releases](platform-servers.md#what-a-release-is) | To deploy only some changes, Varia [makes a branch](platform-servers.md#deploying-only-some-of-the-changes) |
| 165 | Connections and values set per environment, apart from the workflow | Designed | A project names its connections and parameters. Each environment, such as Test or Production, fills in its own values. [Changing one](platform-servers.md#changing-a-setting) needs no release | |
| 166 | Move the same build from Test to Production, in order | Designed | The same release, with the same number, goes from Dev to Test to Production. [Setup](platform-servers.md#one-server-per-environment) | |
| 167 | Move a release to a separate server, even without a network | Designed | One signed file, without passwords, settings or jobs, can travel on a USB stick. The receiving server checks it | Jobs travel separately, as exported files |
| 168 | Build and deploy from a pipeline such as Azure DevOps | Designed | GitHub, GitLab and Azure DevOps can submit releases without a stored password. Other tools use a token that expires | Ready-made example pipelines to copy |
| 169 | A running job stays on the version it started with | Designed | Executions finish on the release they started with, even if a new one is deployed meanwhile | |
| 170 | Version history of jobs, with compare and undo | Designed | Every save is a numbered version showing who, when, why and what changed. Undo everything, or one job | |
| 171 | Update Varia Server safely, with a way back | Designed | The updater takes a backup, updates, tests, and goes back if a test fails. Workers finish their work first | Updating with no downtime needs a second server, and its guided setup comes in stage 5 |
| 172 | Workflows behave the same after a Varia update | Designed | An update never changes a release. Workers keep old engine versions beside new ones | |
| 173 | Jobs, schedules and settings as files in Git | Designed | Export, import and compare from the app or command line. You see every difference before an import is saved | Who has access is never exported, so permissions cannot be kept in files |
| 174 | Private store of approved libraries and extensions | Designed | Shared libraries use private NuGet feeds, fixed to exact versions. An administrator approves each ready-made extension by its fingerprint, and in Production your own too | A screen to browse what the company has approved |
| 148 | Convert SSIS packages into graphs, with a report of what will not convert | Later | Packages run as steps in stage 3 and convert in stage 6. Each part is marked converted, assisted, hosted as is or unsupported | In stage 6. Write the list of what converts first |
| 150 | Set up the server itself from files (Terraform and similar) | Later | Settings and jobs export to files, and a worker joins with one command. Worker groups and roles are not in files | It can be an extra on top of the command line |
| 153 | Run Varia Server on Kubernetes with a ready setup | Later | A container set for Linux is offered, and the number of workers can follow the load on Kubernetes | Ordinary containers and Windows come first |
| 154 | Build applications on managed build machines | Later | Build steps on separate workers that keep downloaded packages and have no Production access come in stage 6 | Until then, your own build system sends its files to Varia |
| 156 | Release waits for an answer from another system | Later | A rollout graph can wait for an outside answer and run health checks between batches. Going live itself waits only for people | A pipeline can check before it submits, and a rollout graph can wait |
| 157 | Release to a few machines first, or switch traffic between copies | Later | Rollouts go to one machine, then 10%, then the rest, with the health checks you draw between them | Offer side-by-side release as a template, with load balancers as extensions |
| 160 | Temporary environment for each Git branch | Later | Nothing. Unsaved work can run on a development worker, but no environment is made or removed for a branch | Development workers cover the main need |
| 159 | Test only what a change touches, before it is merged | No | Left to your Git tools on purpose. They can run Varia's checker, and deployment shows which graphs changed | Listing changed graphs for a pipeline would be cheap, though |
| 161 | Feature flags: switch application features on and off | No | | That belongs in the application, not in a workflow tool |
| 162 | Different release routes for urgent fixes and early versions | No | Fix this release opens a branch from the exact sources now running. That is the only special route | The urgent fix path covers the common case |
| 163 | Keep a Kubernetes cluster matching its files at all times | No | Left out on purpose, because Argo CD does it well. Varia can still deploy to Kubernetes as a step | Use Argo CD beside Varia |

## Security

| No. | Feature | Decision | What the pages say | Note |
| --- | --- | --- | --- | --- |
| 175 | Reach cloud services without a stored password (managed identity) | Designed | A connection can [sign in as the worker's machine](platform-secrets.md#cloud-sign-in-without-a-password), with a token file or with a certificate | Start with Azure SQL. AWS is left out for now |
| 176 | Sign in to machines with SSH keys, and run as administrator | Designed | Varia makes the key, and you confirm each host's key. Running as administrator is set per step, and the approver sees it. [Reaching a machine](platform-access.md) | Real OpenSSH servers and real sudo are not tested yet |
| 177 | Encrypt network traffic, history, logs and settings | Designed | Passwords, saved rows, backups and Varia's own links are encrypted. History, logs and settings are left to BitLocker, LUKS or your storage. [Table](platform-secrets.md#every-store-and-link) | |
| 183 | Limits on what extension code can do | Designed | In Production an administrator approves the exact version and sees what it uses. Elsewhere your project's own extensions count as project code. [Safeguards](platform-extensions.md#what-the-safeguards-do) | Nothing stops harmful code inside a process |
| 184 | Remove passwords from logs automatically | Designed | The worker replaces every password it was given before a line leaves it | |
| 189 | Sign in with the company account (Entra, Windows domain) | Designed | Entra ID, Okta and similar providers, a Windows domain, or built-in accounts. Company groups can be given roles | Windows domain sign-in when Varia Server runs on Linux, which is planned for later |
| 190 | Second factor, and signing in again for risky actions | Designed | Built-in accounts use an authenticator app or passkey. Approvals, access changes and exporting rows need a fresh sign-in, which covers the same kind of action for 10 minutes | |
| 191 | Remove a leaver quickly and completely | Designed | End access works from the next request. Varia lists the other servers you are signed in to where they still have access. If they had access to the server's host, change the server key, the signing key and the passwords | Ending access on every server at once. You repeat it on each one |
| 192 | Roles and permissions per project and environment, with your own roles | Designed | Six ready roles, plus your own built from a list of rights. Varia explains why someone has a right | Rights on one single job. Today they stop at project and environment |
| 193 | Passwords stored encrypted, usable by jobs but not readable | Designed | The server encrypts each password with one key, which Varia makes or you provide. Jobs use passwords, and no screen shows them. [How](platform-secrets.md#one-key) | Whoever controls the server can read them, as with SSISDB |
| 194 | Reach databases with a Windows account, no stored password | Designed | Windows accounts and Kerberos work through the worker's own account, with nothing stored | A setup guide for Linux workers that use Kerberos |
| 195 | Get in when the company sign-in is down | Designed | Jobs carry on, open sessions last out their time, and one built-in administrator can always sign in | |
| 196 | Choose which account a job runs under | Designed | A group of workers shares one account, and a connection chooses its group. One graph can use several groups | A second account needs its own workers. SQL Server Agent needs only a proxy |
| 197 | Only signed releases can run | Designed | A trusted build machine signs each release. In Production a person also approves it, and the server signs. Workers check each part against the signed list | This does not stop whoever controls the server |
| 198 | Keep row data out of errors and logs | Designed | Only people with the See row data right can read error texts, log output from your code, or saved rows | Removing passwords from logs is a feature of its own here |
| 199 | Works in closed networks without open ports on workers | Designed | Workers call the server, never the other way round. A worker inside a factory needs no open port | |
| 179 | Accounts added and removed by the company directory (SCIM) | Later | Nothing is pushed from the directory. Groups are supported, and a leaver is noticed within 15 minutes to an hour | Groups and the hourly check cover most of it |
| 181 | Government-approved encryption (FIPS 140) | Later | Passwords, stored data and releases use only post-quantum methods approved by NIST. Network links use TLS 1.3, which may still use an older method. [Methods](platform-secrets.md#the-methods) | FIPS 140 is not a goal for now |
| 185 | Mask personal data while it is loaded | Later | Columns marked as masked are hidden when captured rows are exported. Ordinary loads are not masked | The masking steps can be extensions |
| 186 | Encrypt all stored data with the company's own key | Later | Passwords, saved rows and backups use the server key, which you can provide. Varia does not encrypt history and settings | Disk or database encryption does this today |
| 178 | Use passwords from a vault the company already runs | Extension | A password source is an extension, ready with the first server. [Another vault](platform-secrets.md#another-vault) | |
| 180 | Check applications for known security flaws before release | Extension | Nothing. Varia proves who built a file, not whether its contents are safe | Existing scanners can run as a step that stops the release |
| 182 | Outside security certificates (SOC 2, ISO 27001) | No | | Not a goal for a hobby project |
| 187 | Direct sign-in through SAML or a typed domain password (LDAP) | No | Left out on purpose. A free product such as Keycloak can translate SAML, an older sign-in standard | Most providers support the newer OpenID Connect too |
| 188 | Allow sign-in only from chosen network addresses | No | Nothing. The server runs inside your own network | The company firewall already does this |

## Operations and monitoring

| No. | Feature | Decision | What the pages say | Note |
| --- | --- | --- | --- | --- |
| 200 | Which application version is on which machine | Designed | Applications by environment, down to each machine, with *partly* and *unknown* shown as such. [Which version is where](platform-builds.md#which-version-is-where) | Changes made by hand show only after a job runs the checks |
| 201 | Step logs with chosen detail level and a search screen | Designed | Four levels, a search screen, limits and cleanup. [Step logs](platform-operating.md#step-logs) | |
| 204 | Send job and step logs to Splunk, Datadog or similar | Designed | Through OpenTelemetry, once you enter an address. [Monitoring](platform-operating.md#outside-monitoring) | |
| 205 | Performance numbers that outside monitoring tools can read | Designed | Through OpenTelemetry, once you enter an address. [Monitoring](platform-operating.md#outside-monitoring) | |
| 207 | Warn when a table has not been updated in time | Designed | An hourly graph with one Check table step and its rule `fresh`. [Late tables](platform-operating.md#charts-late-tables-and-being-told) | |
| 210 | Charts of run times and failures over weeks | Designed | Per job, and as Trends over all jobs. [Charts](platform-operating.md#charts-late-tables-and-being-told) | |
| 212 | History page for each managed machine | Designed | Installed versions, owed restarts, unknown results and every execution that touched it, from records the server already has. [The page](platform-builds.md#a-page-for-each-machine) | Leaves out cloud machines that are rebuilt all the time |
| 213 | Tell people about success, or that their approval is needed | Designed | [On the job page](platform-operating.md#charts-late-tables-and-being-told) | |
| 215 | Reports to export or mail on a schedule | Designed | The history pages can be saved to a file. [Charts](platform-operating.md#charts-late-tables-and-being-told) | Mailed reports come later |
| 221 | Live progress, run history and job control on one screen | Designed | One status sentence per job, a timeline, and each execution opened on its graph with row counts, timings, memory and reasons | Step logs are a separate row |
| 222 | Alerts when a job fails, is late or runs too long | Designed | One alert per problem, by mail or signed webhook, closed when the problem clears. A job can start when an alert opens | Row count limits must be drawn in the graph. Teams alerts come as an extension in stage 3, and Slack after that |
| 223 | Own an alert, pass it on, or silence it | Designed | Mark an alert as yours, pass it on after a set time, quiet it until a time, and a weekly rota with swaps | Phone calls, texts and large rotas need an outside on-call service |
| 224 | Warning when Varia Server itself is down or stuck | Designed | You can let a worker on another machine watch the server. It sends mail or a webhook if the server stops or hangs | With everything on one machine, nobody is left to warn you |
| 225 | Automatic clean-up of old history and logs | Designed | Runs every night from the first day. How long each kind stays, and how much room it may take, are settings. [Cleanup and size limits](platform-events.md#cleanup-and-size-limits) | Audit records stay until an administrator removes them |
| 226 | See why a job has not run | Designed | The job page answers "Why didn't it run?": disabled, waiting for which job, skipped by which rule, or replaced by a later start | |
| 227 | One view across several servers and environments | Designed | A tree of servers like Object Explorer. Search, compare, timeline and alerts span all of them, one list shows what needs you, and changes go to one environment | |
| 228 | Ready procedures for routine and emergency work on machines | Designed | Any graph can be a job started with Run now. A role such as Night shift can run it but not edit it | |
| 202 | Watch and repair from a web browser | Later | A web version comes last, for watching, stopping, retrying and answering waits. Its limits are listed, not its screens | As planned: last in stage 6. Keep the server's protocol ready for it |
| 203 | Predict that a chain of jobs will miss its deadline | Later | Each job has not-after and finish-by times, and alerts when it runs far longer than usual. A chain shares one alert | Stage 5. It needs saved run times, and needed jobs are already known |
| 206 | Move old history to an archive you can still search | Later | Nothing. History past its limit is deleted, apart from a few records that are always kept | Stage 5: write old history to files before deleting it |
| 208 | Use of the server added up per team or project | Later | Each execution shows its time, memory and bytes. Nothing adds them up by project | Save small daily totals from stage 3, and show them in stage 5 |
| 209 | Cost in money per job, such as BigQuery charges | Later | Nothing, although BigQuery is one of the first five connectors | Let the BigQuery connector report bytes billed, and add up from that |
| 211 | Simple view for business users of their own processes | Later | Nothing. A custom role can limit rights, but jobs are not grouped into something like "month-end close" | With the web version. These people will not install a desktop app |
| 220 | Planning capacity ahead | Later | A capacity page names the measured bottleneck and walks you through the fix. It shows today, not growth | Trend charts answer most of this first |
| 214 | Open a ticket automatically when something fails | Extension | A job can start when an alert opens and call a ticket system over HTTP. Signed webhooks go out too | Until someone writes one, a graph can open the ticket over HTTP |
| 216 | Reports on hours or money saved by automation | No | | The savings are guesses, and it helps no operator |
| 217 | Unit test results and code coverage per build | No | Nothing for application tests. The deploy screen shows only results of Rune's own test files | Your Git or build tool already shows these |
| 218 | Delivery performance scores (how often and how fast you release) | No | | The history is there if someone wants to calculate it |
| 219 | Phone app | No | | The later web version can work on a phone screen |

## Governance

| No. | Feature | Decision | What the pages say | Note |
| --- | --- | --- | --- | --- |
| 229 | Audit record of who changed, released and ran what | Designed | Part of the core server. [Audit record](platform-operating.md#the-audit-record) | |
| 230 | Copy the audit record to the company's security log system | Designed | As OpenTelemetry logs, with confirmed delivery | |
| 250 | Release approval, with a second person if you want | Designed | A named person approves each Production release by signing in again, unless administrators turn that off. A second person is a switch. [How](platform-servers.md#deploying-and-who-may) | |
| 251 | Hide personal and sensitive values from operators | Designed | Seeing row data is a separate right. Without it, error texts are hidden too. Masked columns show as dots on every screen, and uncovering one on a server is recorded | Exports replace masked columns |
| 252 | Separate teams on one server, each managing its own area | Designed | Rights are given per server, project, environment, or project in one environment. Environment managers give roles only for their own area | A rule that only one project may use certain workers |
| 253 | See who can do what, and why | Designed | Ask "Who can deploy to Production?" and get every grant that allows it. Changes to access show who gains or loses rights | A reminder to review and sign off everyone's access, for example each quarter |
| 254 | See what a change will break before it goes live | Designed | The deploy screen names jobs that no longer fit. A changed Blueprint is compared with its last published version | Which graphs break if a table column is dropped, and reports outside Rune that read the same tables |
| 231 | Send lineage to a data catalogue such as Purview | Extension | | Once Rune records its own lineage. OpenLineage is the format to choose |
| 242 | Data quality scores over time | Extension | Nothing ready. Bad-row outputs, limits and Functions let someone build rules, but nothing keeps a score | Users can also save check results to a table of their own |
| 249 | Find duplicate people or companies, and check postal addresses | Extension | Nothing ready. The clean-address Blueprint is only an example that a user would write | Address checking needs bought data for each country |
| 233 | Data profiling: patterns, empty values and value spread | Revisit | | It fits SQL Workbench as well as Rune, because it only reads |
| 240 | See which graphs read and write each table (lineage) | Revisit | A table in Object Explorer could show which graphs read or write it | Not decided |
| 241 | Allow or block certain steps and extensions | Revisit | In Production an administrator approves each extension by its exact version. Built-in steps cannot be blocked | In stage 3: a list of blocked steps per environment |
| 244 | Lineage for each column | Revisit | Nothing to look at. Rune must follow a masked column through every step, so part of the work is planned anyway | For the picture. Record column links from stage 3, because history cannot be recreated |
| 245 | Release notes with linked work items and commits | Revisit | No notes or work items. The deploy screen shows differences in graphs, and settings that are new | Start by listing the Git commits since the last release |
| 246 | Sensitivity labels that follow the data | Revisit | No labels. A column can be marked masked, and that mark follows it through every step | The masked mark covers the main need and shows how to do it |
| 247 | Contact person and tags on jobs | Revisit | Graph files have a description line. Jobs have no owner on purpose, so they keep running when someone leaves | In stage 3. Two text fields, separate from who runs the job |
| 248 | Documentation pages made from the project | Revisit | A graph file can hold a description line. Nothing turns these into pages | A command that writes web pages from the files is enough |
| 232 | Searchable list of tables with owner, description and last load | No | No such list. The page Loads lists load steps with their tables and last load, from history only | Object Explorer could show which graphs use a table, see 240 |
| 234 | Security setup guide for administrators | No | No guide is planned, although the security design itself is detailed | Users can add this with extensions |
| 235 | Block releases during a period, such as year end | No | Nothing. A release can go live at a booked time, and maintenance holds job starts, but neither blocks releases | Users can add this with extensions |
| 236 | Write the change ticket's number on a release | No | Nothing. No page gives a release a field for a ticket number | Users can add this with extensions |
| 237 | Hold a release until its change ticket is approved | No | Nothing. People approve releases inside Rune only. A graph can wait for an outside answer, but a release cannot | Users can add this with extensions |
| 238 | Privacy duties: stop deletion, or erase one person's data | No | Nothing for either duty. Saved copies of rows are encrypted and expire, which makes the problem smaller | Users can add this with extensions |
| 239 | Follow one single row through every step and replay it | No | Nothing per row. You can replay from a Stage, or from first rows you asked to capture | Tracking every row slows large loads. Saved rows plus replay cover repairs |
| 243 | Check a proposed code change before it is merged | No | Left to your Git tools on purpose. They can run the command rune check on each change | Ship a sample GitHub and Azure DevOps file instead |

## Extensibility

| No. | Feature | Decision | What the pages say | Note |
| --- | --- | --- | --- | --- |
| 255 | Kit for writing installable steps, connectors and events | Designed | Public interfaces, a test kit, and compiling inside Varia. [Extensions](platform-extensions.md) | The interfaces themselves are written in stages 0 and 1 |
| 263 | Your own C# code as a step | Designed | A plain C# method becomes a node. A Script can also change rows or be a source, with pinned packages | A Script as a row destination, which the SSIS Script Component allows, is not mentioned |
| 264 | Make your own reusable step from existing ones | Designed | A Blueprint is a graph with declared inputs and outputs, used like any other step and shared as a package | |
| 272 | Your own forms, lists, checks and buttons for a step | Designed | An extension describes its panel and supplies C# methods. Varia draws it. [Forms and looks](platform-extensions.md#forms-and-looks) | Our own steps use the same |
| 256 | A documented API to control Varia Server from other programs | Later | A webhook can start a job and return its result. The command line can start one. No list of calls | The command line is enough for now |
| 259 | Python steps | Extension | No Python step. Scripts are C# only, and a graph can start Python as an outside program | A C# extension can start Python, so build one as an example |
| 261 | Exchange trading documents with partners (EDI orders and invoices) | Extension | Not mentioned. An extension could read and write such files | A special field with its own products |
| 257 | Public place to find extensions and templates | No | | See 258 |
| 258 | Private company place for approved extensions | No | Extensions are part of the project, so they are already private | A central place is not needed now |
| 260 | Offer a graph as a web service to other systems | No | A webhook can wait a set time and answer with the execution's result | The rest. The waiting webhook covers simple needs |
| 262 | Add your own pages and buttons to Varia | No | Varia draws every panel. For forms and buttons, see 272 | No built-in part needs its own pages, main menu items or drawing |

Numbers 265 to 271 are not used.
