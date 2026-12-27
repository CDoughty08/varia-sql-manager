# Surviving failure

Part of the [platform proposal](platform-proposal.md). Status: for discussion. It was tested only in a model, apart from
the example with a marker, which ran on SQL Server.

On this page *the server* means the Varia Server, never your SQL Server. It hands out work in *pieces*, such as one step
or one Data Flow, and a [worker](platform-workers.md) is a process that runs them. A worker or the network can die at
any moment. This page says how Rune avoids loading twice or losing rows.

## What Rune records

Before a step does anything outside Rune, such as a commit or a mail, Rune saves that it is about to. The record names the
step, the calls and loop turns around it, and the attempt. A [retry](platform-executions.md#retry) takes these records
over, so it knows what is already done. A new attempt starts only after the one before it has failed, been closed, or been
settled in the way you chose. All of this is in Rune's own store.

## Ask before committing

Before each commit, or anything else that cannot be taken back, the worker asks the server for permission. In one step
the server saves *may commit* for this attempt and this worker process, or refuses because the attempt is closed. It
answers only once that is saved safely. No answer never means yes. An [extension](platform-extensions.md#a-commit) says
when it is ready and waits for Rune to say *commit*. Rune cannot force that on someone else's code, so there the rule is
the publisher's promise.

| State | Meaning | Next |
| --- | --- | --- |
| Not started | Nothing recorded yet | Safe to run |
| In progress | The worker has no permission to commit yet | Wait. If contact is lost for five minutes, unless you change that, the attempt is closed. It can never commit afterwards, so its piece runs again at once, apart from the Functions described below |
| May commit | Permission given, no result yet | Wait for the worker. If contact is lost, the result is unknown. One exception is below |
| Committed | The target confirmed it | Skip on retry |
| Failed | The target confirmed it did not happen, or the database itself answered [your own SQL](#your-own-sql) with an error and nothing had been committed. A connection lost before permission was given counts as failed too, because nothing was committed. After permission, a lost connection, or a timeout that the database did not confirm, is no answer and gives Unknown | Try again as often as you set |
| **Unknown** | Permission was given and the result was lost, [your own SQL](#your-own-sql) or a [trigger](#triggers) ended Rune's transaction, or SQL failed that [hides what it did](#your-own-sql) | What you chose on the step decides. In the other cases, always a person |

- **Losing contact.** Each execution has a process of its own on the worker, and a separate process tells the server every
  few seconds that the worker is alive. So busy code cannot block that signal. Time when no server is running, or its
  database does not answer, does not count towards the five minutes.
- **If only the execution's process dies,** that is reported at once. Any program that an extension had started through
  Rune's tools is ended too, and the attempt is over only when that has happened.
- **The exception.** If that process died before it noted that it was about to send the commit, nothing was sent. The
  attempt is then closed, like one that is still in progress.

## Did it arrive?

A worker sends its commit and the network dies. The rows may be there or not, and Rune does not guess. Every step that
writes or sends something has a setting, **If the result is unknown**. For the steps inside a [Data
Flow](platform-proposal.md#the-canvas), it is set on the Data Flow only. Rune uses it only if it cannot find out by
itself. A database can sometimes [say what happened](#wait-until-the-old-attempt-is-over-then-look), a [file
step](platform-files.md#file-steps) looks at the file's size and hash, and a [host
step](platform-automation.md#safety-when-things-break) looks at the host. A *one transaction* Sequence has one setting for
everything in it. If you choose nothing, a person is asked. The form may suggest another answer, but never fills it in.

| Setting | What happens | Suggested for |
| --- | --- | --- |
| **Ask a person** | The step waits and an alert opens. The screen says whether the old transaction may still be running, because *not loaded* runs the step again, and too early that can double rows | Adding rows, web calls, mail |
| **Run it again** | The step repeats. If Rune can see the old transaction, it first waits until that is over. If it cannot, the step says what can go wrong before you choose this. A step that adds rows always warns that they can double | Steps you designed to be repeated: a merge on a key with a unique index (without the index the form warns), deleting one day's rows and loading them again, or emptying and loading in one transaction |
| **My own check** | A query, step or Function that you write answers *loaded*, *not loaded* or *cannot tell*. *Cannot tell* asks a person | Targets where your own graph writes something you can look for, such as a [value saved with the load](platform-executions.md#keeping-a-value-between-executions) |

**Settling an unknown result** as *loaded* or *not loaded* needs a note on where the person looked. It needs no fresh
sign-in. The note is in the [audit record](platform-operating.md#the-audit-record).

If the old worker later reports something else than was decided, an alert opens and the execution shows *loaded twice* or
*not loaded*.

## Functions

A [Function](platform-functions.md#function-or-graph) is visual code that runs as one piece, so it starts again from its
top. If its worker is lost after it did something that starting over would repeat, it does not run again by itself. The
same setting decides. Calls you marked **Remember** are not repeated, because Rune has saved their answers. A Function can
have several calls running at once, so it can leave several Unknowns. With *Run it again*, the Function starts from its
top by itself. With *Ask a person*, all are listed and a person settles each one. *Loaded* then means that one call, not
the whole Function. After that, or if no call was unknown, the person chooses: start the Function again from its top,
which repeats every call that is not remembered, or [mark it as done](platform-operating.md#three-more-ways-to-recover). A
remembered call that was settled as loaded is not repeated. If the Function needs its answer, the person types it. *My own
check* answers for the whole Function, so its *loaded* must mean that all the work is done.

**A Function inside a Data Flow** makes the whole Data Flow wait in the same way. The Data Flow's setting decides, for the
Function's calls and for the load. A check of your own is then asked about each one whose result is unknown. **A Script**
counts as one call, because Rune cannot see inside it. Unless it is labelled [*pure* or
*reads*](platform-functions.md#power-without-surprises), the worker gets permission before it starts, as for [SQL without
a transaction](#your-own-sql). So if the worker is lost, the result is Unknown.

## Wait until the old attempt is over, then look

A check that looks too early finds nothing, while the old commit may still be on its way. So its *not loaded* counts only
once the old transaction is over. If Rune cannot see that, it counts as *cannot tell*, unless the check itself [blocks the
old attempt](#proof-inside-the-target-is-yours-to-build). Rune finds out by reading whether the old transaction is over.
Before it asks for permission, the worker reads the transaction's number, the name of the database server and when that
database server last started. On SQL Server it also reads [what a restore would
change](platform-executions.md#was-the-target-restored). It sends them with the request, and the step shows that it reads
them.

**If permission came before your SQL or before the first row,** the old transaction is not enough, because marked SQL can
end it and write rows afterwards. Then *not loaded* counts only once the old connection is gone too. The worker also sends
its session number and when it signed in, because the server gives the number again. If the old worker hangs, everyone
waits until it is ended.

The request also carries the step's results and changed variables, which count once the commit is confirmed. SQL without a
transaction has no result yet at that moment. If it turns out to be loaded and a later step needs the result, a person
types it.

- **PostgreSQL** can say what became of a recent transaction, through `pg_xact_status`. That should settle most lost
  replies without anyone.
- **SQL Server** can say only whether a transaction is still active or a connection still there, and only to a login with
  `VIEW SERVER STATE`, or `VIEW SERVER PERFORMANCE STATE` from 2022. The setup guide mentions this right as optional, and
  says that it also shows what everyone else on that server is running.
- **After a restart, or a failover to a copy,** Rune counts the old transaction as one it cannot see. A copy that was
  behind may never have received that transaction, and may since have given its number to a different one.
- **A web call, or SQL without a transaction,** cannot be seen at all: *not active* may mean *not arrived yet*.

Your check must look for its own rows, and only at committed ones. A query with `NOLOCK` can see rows that are later
rolled back.

## Proof inside the target is yours to build

Make a table with a unique key. Let the load write a marker there with the *attempt id*, which is new for each attempt,
as a second destination marked [commit together](platform-proposal.md#the-canvas). Your check then tries to write
*closed* under the same id. If that works, the old attempt can never commit, so you tick *this check blocks the old
attempt* and Rune need not wait. If the marker is already there, the load is done. On SQL Server, with a stalled worker,
this gave the right answer each time. Rune ships it as an example to copy.

It does not work where [permission came first](#wait-until-the-old-attempt-is-over-then-look). The marker speaks only for
its transaction, and marked SQL can go on after it. There, *closed* counts as *cannot tell*.

## Your own SQL

Your SQL runs as you wrote it, apart from two things that the step shows:

- **`GO` on a line of its own** splits it into batches, as in SSMS, also with [a count or a
  comment](https://learn.microsoft.com/en-us/sql/t-sql/language-elements/sql-server-utilities-statements-go) after it, but
  not inside a comment or quoted text. They use one connection, and a batch that fails stops the
  ones after it.
- **Stop at the first error** sends [`SET XACT_ABORT
  ON`](https://learn.microsoft.com/en-us/sql/t-sql/statements/set-xact-abort-transact-sql) first. It is on for a new step.
  Without it, SQL Server can carry on inside a batch, so an insert fails and the delete after it still runs. It does not
  stop after a `RAISERROR`. Use `THROW` for that.

No transaction is added unless you ask for one. Without one, each statement may commit by itself, so the worker gets
permission before it sends the SQL. If the worker is then lost, the result is unknown.

**A query that only reads.** A query step or source marked *only reads* needs no permission and is simply asked again.
Rune sets that mark only for a plain `SELECT`, not for a procedure, which may mark rows as taken. The step shows the
reason beside the mark, and you can change it.

**If a later statement fails** in SQL without a transaction, the step has failed but the earlier ones stay, and a new try
or a retry runs them again. The step warns about this and offers a transaction.

**Inside a transaction,** SQL that starts a job, calls another server or ends the transaction itself can act
before the commit. Such SQL is marked, so that the worker gets permission before it sends it. Rune leaves SQL unmarked
only if it recognises every statement as plain: `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `MERGE` and similar. It marks
everything else by itself: SQL that it cannot read, every `EXEC`, `INSERT ... EXEC`, a procedure called without `EXEC`,
SQL put together at run time, `COMMIT`, `ROLLBACK`, a call to another server, and SQL that starts a job. It also marks
`TRY ... CATCH`, because a trigger may refuse a row by rolling back, and SQL that catches this goes on without a
transaction. You can set the mark or take it away.

**A procedure, or SQL with `TRY ... CATCH`, that fails** inside a transaction gives Unknown and not Failed, also if you
took the mark away. Rune cannot see what it did before the error, so a person decides.

Before asking to commit, Rune checks that the transaction it opened is still open, and stops as Unknown if it is not. Then
a person always decides, because another try would end the same way. Rune also checks that the SQL left no transaction of
its own open. If it did, Rune rolls back and the step fails.

**No database driver or HTTP library** may repeat by itself what was sent with permission. [.NET's HTTP library
does](platform-web.md#limits-and-failures) unless Rune prevents it.

### Triggers

A trigger in your database can commit Rune's transaction, also in a load without SQL of your own. Rune does two things
about that, inside a transaction:

- **It looks first.** If a table that the step writes to has a trigger, permission comes before the first row, or before
  your SQL. The same goes if Rune cannot tell, for example with a view, a function, a new table, a table in another
  database, or a delete that may cascade. If the worker is then lost, the result is Unknown, also for a harmless trigger.
- **It checks after an error.** On SQL Server, Rune writes one row into a temporary table of its own connection, in the
  same transaction. If the row is still there after an error, the transaction was committed, and the result is Unknown.
  If the connection is lost before Rune can look, the result is Unknown too where permission came first. The table takes a
  little room in `tempdb` and goes away with the connection.

Rune does not see a trigger that somebody creates after the look, or one that rolls back and then writes rows of the load
itself. The step says so.

## Files

Files go to exactly the path you gave. You choose what happens if the file exists: stop, replace it or add to it. If you
choose nothing, the step stops. A missing folder is an error. You also choose how the file is written:

- **Under a temporary name, then renamed** (suggested). The step shows the name, which is new for each attempt, unless
  [Resume](platform-files.md#sftp-ftp-and-file-stores) is on. A store that cannot rename but never shows half a file, such
  as S3, gets the real name at once. Permission comes before the rename, so half a file never appears under the real name.
- **Straight into the file.** Permission comes before the first byte, because nothing can be taken back. If the worker
  is lost, the result is unknown and half a file may be there. Adding to it again can double rows.

Rune names any file left over and leaves it there.

## What it costs

Without the server nothing new commits, and a [waiting worker](platform-workers.md#how-work-reaches-a-worker) may have
to roll back. One permission took about 1.2 ms on one PC with SQLite; PostgreSQL still has to be measured. At that rate
100,000 commits, one after another, add two minutes, and over an hour if the server is 40 ms away. The designer shows
the figure. If Rune's store has a second copy, that copy confirms each permission before the worker hears yes, because a
forgotten one could double a load. If a worker asks twice, the server saves again before it answers and does not only read,
because PostgreSQL can [show a row that the copy has not
confirmed](https://patroni.readthedocs.io/en/latest/replication_modes.html).

## What I tested

This is a model, not real databases. It tried every order of lost messages, stalls and deaths in small setups, up to
12.5 million states, and then 208,337 random runs. With *Ask a person*, or a check made after the old transaction was
over, no load was doubled or lost. In runs made hostile on purpose, acting on a check that looked too early doubled
79,259 of 108,757 loads. I also put mistakes into the design on purpose. Some showed so rarely in random runs that the
test of every order must stay part of Rune's own tests.

## What each step can promise

Every destination shows one of four. A step on a [host](platform-automation.md#safety-when-things-break) never shows
*once*, because a host has no transactions:

| Label | Meaning |
| --- | --- |
| **Once** | If a reply is lost, the database can say what happened, so the step is neither repeated nor skipped wrongly. If only your own check can say, the label reads *once, by your own check*, and is as good as that check |
| **Repeatable** | Running it again gives the same end state in the target. Triggers in your database run again too, and a temporal table keeps one more old version of each row |
| **At least once** | You chose *Run it again*, and a repeat would show, such as a second mail |
| **At most once** | Rune never repeats it by itself after a lost reply. A person says what happened |

So adding rows in SQL Server shows *at most once*, or *once, by your own check*. A web call or mail needs a way to ask the
other side before it can show *once*. A web call with an [idempotency key](platform-web.md#limits-and-failures) shows
*repeatable*, for as long as the service remembers the key.
