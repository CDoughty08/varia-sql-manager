# Moving from SQL Server Agent

Part of the [platform proposal](platform-proposal.md). Status: my proposal, for stage 3. Schedules and step jumps were
tried in a small prototype. The rest is on paper.

1. **Pick jobs** from a server. SQL Server's own jobs and those for replication are listed but not ticked.
2. **Read the report.** It shows each graph beside its Agent steps, each schedule in words, and what will not move.
3. **Write the files.** Each job becomes one `.graph`, with its SQL and scripts beside it, in a Git project you pick. The
   jobs and events go into a file like an [export](platform-events.md#copies-in-git).
4. **Deploy** the project. For each new connection, the deploy screen offers the server and database that the Agent step
   used, and you choose how to sign in. Then **Import** that file. The jobs arrive disabled.

Varia only reads `msdb`.
[SQLAgentReaderRole](https://learn.microsoft.com/en-us/ssms/agent/sql-server-agent-fixed-database-roles) sees all jobs,
steps and schedules. SQLAgentOperatorRole also sees alerts and proxies.

## Steps

| Agent step | Becomes |
| --- | --- |
| **T-SQL** | A SQL step with a `.sql` file and a connection for that server and database. `GO` [still splits batches](platform-recovery.md#your-own-sql) |
| **SSIS in SSISDB** | The [SSIS step](platform-files.md#run-an-ssis-package), with its parameters and environment |
| **SSIS from a file, `msdb` or the package store** | `dtexec` with [the same options](https://learn.microsoft.com/en-us/sql/integration-services/packages/dtexec-utility), on a worker that has SSIS |
| **CmdExec** | A program step with its success code. You rewrite commands with several lines, `>` or a pipe |
| **PowerShell** | A PowerShell step, which stops at any error unless you turn that off |
| **ActiveX script** | Not moved. [Gone since SQL Server 2016](https://learn.microsoft.com/en-us/ssms/agent/create-an-activex-script-job-step) |
| **Analysis Services** | Not moved until an extension has a step for it |
| **Replication**, all five kinds | Not moved |

A step that cannot move, or that you must rewrite, such as a command with a pipe, does not stop the import. It is written
with its old text, the report names it, and the graph does not build until you have changed or removed it.

- **Passwords.** Commands can hold one, such as `sqlcmd -P`, and these files go into Git. If Varia finds
  one, you first move it to a secret. The search can miss some.
- **Quotes.** Agent's own sessions on the server I looked at had `QUOTED_IDENTIFIER` off, so `"text"` is text there. Each
  SQL file starts with that setting.
- **Retries** keep their number and wait.
- **After an error in T-SQL,** an ordinary connection can carry on with the next statement, while Agent is said to stop
  the step. So imported steps have [*Stop at the first error*](platform-recovery.md#your-own-sql) on. That does not stop
  after a `RAISERROR`, so the report names every SQL step that uses one.
- **Run as.** The report names the account each step used. In Rune the connection's login or the
  [pool's](platform-workers.md#pools) account decides, so a proxy needs a pool. A database user becomes an `EXECUTE AS
  USER` line. Saved passwords cannot be read.
- **Output files.** Output goes to Rune's log. If something reads the file, add a step that writes it.
- **SQL that calls `sp_start_job`** still starts the Agent job. The report suggests [Start
  job](platform-events.md#start-a-job-from-a-graph).

**[Tokens](https://learn.microsoft.com/en-us/ssms/agent/use-tokens-in-job-steps).** In SQL,
`N'$(ESCAPE_SQUOTE(JOBNAME))'` becomes the parameter `@JobName`. You rewrite a token inside a longer text.

| Token | Filled from |
| --- | --- |
| Job and step name, step number, dates and times | The execution |
| `SRVR`, `INST`, `MACH`, folders | A graph parameter with the old value |
| `STEPCT` | The loop's turn number |
| `JOBID`, `A-...`, `WMI(...)` and the rest | Nothing. You decide |

## Jumps

An Agent step can go to any other step. Rune looks for containers that do the same:

| In Agent | In the graph |
| --- | --- |
| On failure, quit with failure | Steps in a row |
| On failure, go to the next step | A Sequence with an empty Catch |
| On failure, quit with success | A Catch with an **End** step |
| Many steps fail to one mail step | One Sequence around them, with a failure wire to the mail. A Catch, if the job then ends as succeeded |
| On success, skip steps | The skipped steps in a Catch |
| Success and failure each run other steps, then meet | A Sequence with a Catch, then an If on how it ended |
| A jump back | A While that ends with Break. Agent has no limit, so the report suggests one |

This is the start of `syspolicy_purge_history`, which comes with SQL Server:

```kdl
sequence verify id=q4m8t {
  step automation-on tool=sql.run id=s7h2k {
    connection policy
    query file="./1-verify-automation.sql"
  }
  catch {
    step stop tool=graph.end id=s3n9w
  }
} // verify
```

- **It is checked.** Varia reads the jumps back out of the graph. If one differs from Agent's, nothing is written.
- **If jumps cross,** no nesting fits. The job is not written, and the report names the steps whose jumps cross, so that
  you can draw it yourself.
- **Named in the report:** steps that nothing reaches, which are left out, and a last step set to *go to the next step*,
  which makes Agent fail the job.
- **After a caught error** Agent says *Succeeded*. Rune says *Succeeded, 1 error caught*.

## Schedules

| Agent schedule | Event |
| --- | --- |
| One time | One start, or left out if it has passed |
| Daily, weekly, monthly, *last weekday of the month* | The same. Day 31 skips shorter months |
| Every 2 weeks or 3 months | The same, counted from Agent's next start, or from a date you pick if there is none, because Agent [ignores an old start date](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-add-schedule-transact-sql) |
| Every 15 minutes from 08:00 to 18:00 | The same, beginning again at 08:00 each day |
| Every hour from 22:00 to 06:00 | Daily: into the next morning. Weekly and monthly: until midnight |
| When Agent starts, when the processor is idle | Not moved. Choose a time |

- **Time zone.** Agent uses the server's local time. SQL Server [names its
  zone](https://learn.microsoft.com/en-us/sql/t-sql/functions/current-timezone-id-transact-sql) from 2022. For older ones
  you pick it. [Rune's rules](platform-events.md#schedules-and-webhooks-in-detail) apply when clocks change.
- **Each schedule** becomes an event, and a shared one a shared event. If a shared schedule runs every 2 weeks or 3
  months, its jobs can have different turns in Agent. Then each job gets an event of its own. Start and end dates and the
  on/off switch are kept.

## The rest of the job

| In Agent | In Rune |
| --- | --- |
| Mail to an operator | *Who is told*, with the address. Pager and net send are not moved |
| An alert that starts the job | Listed. It needs the [alert event](platform-parity.md#scheduling-and-events), planned as an extension |
| Multi-server job | One job, whose graph [loops over the servers](platform-containers.md#loops-for-big-and-wide-work) and gives a result for each |
| Owner, category, event log, *delete the job afterwards* | Listed, not moved |
| History | Stays in `msdb` |

## Without running twice

Varia never changes the Agent job. The list of moves is kept with the project, because a move can take weeks. You can move
one job at a time, because an Agent job can start a Rune job from the [command line](platform-operating.md#command-line).

1. Run the graph in Development and compare its result with Agent's.
2. **Read Agent again** shows what changed there since the import.
3. Disable that job in SQL Workbench, which Varia opens for you, and let a running one finish. A disabled job [can still
   be started by
   hand](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-add-job-transact-sql).
4. Enable the Rune job, and choose *leave* for the starts it missed before the move. Varia warns if it can see that the
   Agent job is still enabled or running.

## What exists and what was tested

SQL Workbench [already has](sql-server-agent.md) the `msdb` readers, step drawing, next-start calculator, SSIS command
reader and job comparison.

- **Jumps:** all possible jobs of three and four steps. Containers fitted 97% and 89% of them, and over 99% of those that
  only jump forward. Each graph had the same jumps as its job.
- **Schedules:** every documented code, and up to 25 starts of 4,380 invented schedules against the app's calculator.
- **Not tested:** running a converted job, and T-SQL after an error. One author says [Agent
  stops the step at once](https://www.red-gate.com/simple-talk/other/do-i-ask-too-much-of-my-beloved-rdbms/).
