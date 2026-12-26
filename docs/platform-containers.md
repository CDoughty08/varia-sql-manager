# Containers

Part of the [platform proposal](platform-proposal.md). Status: settled are nested containers in the style of SSIS, and no
built-in way to cut up a large load. The detailed rules here are for discussion.

Loops and branches are containers, like the Sequence and Loop containers in SSIS. Graphs and Functions use the same
ones, drawn and edited the same way. Any container can hold any other, to any depth, except that a [Data
Flow](platform-proposal.md#the-canvas) holds only row steps.

| Container | What it does |
| --- | --- |
| **Data Flow** | Holds steps that rows stream through. Graphs only |
| **Sequence** | Gives several steps one result, one time limit and one off switch. It can also be [one transaction](#one-transaction), or [keep one connection](#keep-one-connection) |
| **For each** | Repeats for every item in a list, one at a time unless you allow more |
| **For**, **While** | Repeats by count or condition. While also has a highest number of turns |
| **For each target** | For each, for [machines](platform-automation.md), with batches and the health check you draw. Graphs only |
| **If**, **Switch** | One lane per choice. A Switch fails if its value fits no lane, unless it has an **Otherwise** lane |
| **Parallel** | One lane per thing to do at the same time. Functions only |

## From outside, one node

Order wires connect to a container's edge and never cross into it. What follows waits until everything inside has
finished, then runs on success, on failure, or either way. If several wires lead into one step, each must hold. Failure
wires are the exception: when all their steps have ended, one failure is enough.

Row wires stay inside a Data Flow. The one exception is a wire from a Stage to a later Data Flow, because those rows are
already saved. That Data Flow may sit inside a loop, so you can stage once and then load region by region. Name the region
column on the Stage, so that each turn fetches only its own rows. Otherwise every turn reads the whole Stage. If instead
the Stage is inside a container and its reader is outside, the reader waits for the whole container. From a
loop it gets the rows of every item that filled the Stage. It counts as not chosen only if no item did.

A step that reads what another step gives must come after it, or `rune check` reports an error. Unconnected steps in a
Graph run at the same time, as in SSIS. If one fails, those already running finish, and no new ones start except over its
failure and either-way wires. Choose **Keep going** on the container to let the others run to their end. A Function runs
one step after another, so there an unconnected step is an error, and **Parallel** is how you ask for more.

## Variables and results

- Inner steps see the variables of every container around them. Hiding an outer name is an error, but containers side by
  side may use the same name.
- A loop's own variables start fresh for each item or turn.
- Anything that may run at the same time, or in a Graph's loop with **Keep going**, can read outer variables but not change
  them. It passes values out as
  **results**, such as a sum or a list. An item's results count once, when the item succeeds.
- **For each also returns its items,** a typed list with each item's key, how it ended, its error and its results. A
  later step can filter that list, mail it or load it into a table.

## Loops for big and wide work

**A large load in parts.** Draw a For each over months, key ranges or files, with a maximum at once. Each month here is
one transaction: delete that month, then load it. A failed month rolls back, and a retry repeats only the months that
are missing.

```text
For each month in months, 8 at once
  Sequence, one transaction
    Delete that month from dbo.Sales
    Data Flow: read that month from the source, write it to dbo.Sales
```

Each month is a [piece of work](platform-workers.md#how-work-reaches-a-worker) of its own, so eight months can run on
eight workers. What to know before you draw it:

- **Each item must remove only the rows it writes again.** To replace the whole table, empty it in a step before the
  loop.
- **Readers of the target see some items before others.** If they must not, load a staging table in the loop and publish
  it in one step afterwards.
- **Items that read a live table do not see it at the same moment.** An order whose date moves from March to April
  meanwhile can be loaded twice or not at all. Read from a [database
  snapshot](https://learn.microsoft.com/en-us/sql/relational-databases/databases/database-snapshots-sql-server), from a
  Stage, or only ranges that no longer change.
- **Items that write to one table may wait for each other's locks.** How much that costs is not measured yet.

**The same work on many servers.** A connection is a value with a type, so a graph can have a list of them as a
parameter and loop over it. The job fills the list by picking connections that the environment offers.

```kdl
graph check-databases id=c6t1rf {
  parameter servers type="list<connection>" kind=sqlserver
  for-each server in=servers key="server.Name" id=f8b3m {
    at-once 10
    keep-going #true
    step size tool=sql.query id=s1v7c {
      connection from=server
      query file="./database-size.sql"
    }
  } // server
}
```

With **Keep going**, one server that does not answer does not stop the others. The loop then ends as failed, and its list
shows which servers answered, what they said and what went wrong on the rest. A wire that runs either way can carry on to
a step that mails the list. A retry visits only the servers that failed. The value in the list is the connection's name
and kind, never its password, and each step runs in a pool that can reach that server. If each server or customer also
needs values of its own, loop over a [list of targets](platform-targets.md) instead.

## When something fails

Any container can have a **Catch** and a **Finally** lane, and so can the whole Graph or Function. A Data Flow's lanes
hold ordinary steps, not row steps.

- **Catch.** An error goes to the nearest Catch, outwards one container at a time, and stops there. The lane can read
  `error`, with its `Message`, `Step`, `Number` and `Item`. The container then counts as succeeded, unless the Catch
  itself fails. The execution then ends as *Succeeded, 1 error caught*, and a job can alert on that.
- **A failure wire is not a Catch.** It runs extra work, such as a message, and the execution still ends as failed.
- **An End step** ends the graph it stands in, once the steps already running have finished. You choose *succeeded*,
  *nothing to do*, or *failed* with a message. *Failed* goes to the nearest Catch, like any other error.
- **Finally** runs after success, failure or Stop, from the innermost container outwards. After a Stop, a cancel or a time
  limit, cleanup lanes get their own time allowance, 60 seconds unless you change it. It counts from when the lane begins
  to run. A cleanup step that runs out of time has failed.
- **Unknown results come first.** Neither lane starts while a result inside its own container is unknown, unless a fresh
  start is waiting that [may go ahead without it](platform-executions.md#an-unknown-result-and-a-fresh-start). Loop items
  already running carry on, but new ones wait until the result is settled, unless the loop is set to **Keep going**. After
  a Stop, a cancel or a time limit, a step set to *Run it again* is not repeated. The lanes treat it as failed, but its
  record stays Unknown, so a retry keeps its [write id](platform-executions.md#retry). Cleanup then starts once the old
  transaction is over, or at once if Rune cannot see it, and a retry repeats the step.
- **Loops.** After a failed item, For each starts no new ones, unless you choose **Keep going**, with a limit if you
  like. Either way the loop ends as failed. *Break* also starts no new items, and lets running ones finish.

## Retry in a Graph

A Graph saves its progress inside containers. SSIS checkpoints save nothing for loops, so the whole loop runs again.
Rune resumes inside it.

- For each saves its item list when it starts, so a retry knows which items are left. An item is known by its place in the
  list, or by a key if you give one, which history then shows. Two items with the same key are an error. A nested item is
  identified by the keys of every loop around it. "Copy these 200 tables" repeats only the ones that failed. Large results
  go [where you choose](platform-events.md#where-things-are-kept).
- For and While save their turn number, and If and Switch save the lane they chose. An End step or *Break* that is kept
  still ends the graph or loop. A step or Data Flow saves the variables it changed when it succeeds, so skipping it on a
  retry loses nothing and repeating it counts nothing twice. When a whole container or a finished step runs again, or a
  step is forgotten as described below, the outer variables first go back to what they were when it first started. Each
  kept step after it then sets again what it had saved.
- **A container can be all or nothing.** Set *on retry* to *run again from its start*, and a retry repeats the whole
  container unless it had succeeded. Use it for work that belongs together, such as emptying a staging table, loading it
  and swapping it in. If it publishes with a plain insert, make that its last step, because a retry after a later
  failure would add the rows again. Rune suggests it when one step empties a table that a later step loads.
- A container whose Catch finished counts as done and is skipped whole.
- If only the Finally lane failed, the container counts as failed, but a retry repeats only that lane and not the work it
  undid. This also goes for a container that otherwise starts over.
- **What ran because of a failure is not kept.** If a container did not succeed, a retry starts its Catch or Finally lane
  from the top when it gets there. It also forgets each step that followed a failed one over a failure wire or an
  either-way wire, and everything after that step. So in the [example with many servers](#loops-for-big-and-wide-work), the
  list is mailed again, now complete. If such a step
  adds rows, they are added again. If a step only has to run whether or not another one fails, leave out the wire and choose
  **Keep going** on the container. A retry then keeps what it did.
- A Finally or Catch step, or one that follows a failure or either-way wire, can name the steps or containers whose work it
  **undoes**, such as the load of a staging table that it empties. If the container did not end as
  succeeded, a retry then runs all of them again. For example, a server that Finally put back into rotation is taken out
  again before the update resumes. A cleanup step on an either-way wire runs again after them, even if it had
  succeeded. If the cleanup step did not succeed, the retry first runs that step again,
  because the work may still be there. A step that drops a work table names both the step that made it and the loads
  into it. If it names a step inside
  a Sequence that is one transaction or keeps one connection, that whole Sequence runs again. If a cleanup step names
  nothing, Rune asks whether it undoes something.

In a Function, containers live in memory and a retry starts from the top. If the machine dies, Finally does not run, and
the execution lists the cleanup that is still owed.

## One transaction

A Sequence can be marked **one transaction** when everything it changes uses one database connection. Its steps then run
one at a time, they all commit or none do, and a retry repeats all of them.

**One setting for all.** The Sequence has one number of retries, one wait between them and one answer to [*If the result
is unknown*](platform-recovery.md#did-it-arrive). Those of the steps inside do not count.

**Every step that names this connection works inside the open transaction,** also when it only reads, so a Lookup sees the
rows that an earlier step added. A Data Flow in it follows [the rule below](#keep-one-connection). The build warns
about a step that reads the same database through another connection, because it would wait for this transaction's locks
or miss its rows.

**It cannot contain a wait, an approval or anything that acts outside that database,** because a rollback
would not undo it. To write bad rows to a file, do that in a Data Flow before it, which hands on the good rows through a
Stage.

The Sequence's own Catch and Finally run after the commit or rollback, and nothing inside it can have either lane, because a
caught error could leave half the work to be committed. For the same reason the first failed step ends the Sequence, and
failure wires, either-way wires and **Keep going** are refused inside it, also in a graph it calls. After most errors SQL
Server has already rolled everything back, and a later statement would commit by itself. So before each statement Rune
checks that the transaction is still open, for example when a Function caught the error. A Script must not catch one and
go on.

A Sequence with the same mark inside it, also in a graph it calls,
joins this transaction. An End step in the Sequence commits what was done so far, unless it ends as *failed*. In a graph
that the Sequence calls, End ends only that graph. Without the mark, finished steps stay committed when a later one
fails.

## Keep one connection

A temp table such as `#orders` disappears when its connection closes, and each step normally opens its own. After your own
SQL has used a connection, Rune really closes it and does not give it back to the driver's pool. A connection from the pool
keeps its isolation level, and one left in `EXECUTE AS` fails at its next use (both tested). In a Sequence
marked **Keep one connection**, the steps that use the connection you name share one that stays open. They see the same
temp tables and session settings, as with `RetainSameConnection` in SSIS. It is off by default.

- **Each step still commits by itself.** So a long load does not hold its locks until the last step ends. If all steps
  must commit together, use *one transaction*, which keeps one connection too.
- **The steps run one at a time, on one worker.** The Sequence cannot contain a wait or an approval, because a connection
  cannot stay open for days.
- **A Data Flow inside** can read through that connection or write through it, but not both at once. A Lookup held in
  memory is read before the first row is written, so it may use the same connection as the destination. For anything
  else, put a Stage between two Data Flows.
- **At the end the connection is closed,** also after a failure or Stop. Its temp tables and settings never reach other
  work.

**The weak point is retry.** If the connection or the worker is lost, the temp tables are gone, so the whole Sequence runs
again from its first step. A retry does the same. Steps that had committed then run a second time, and a plain insert adds
its rows twice. The Sequence therefore lists each step that is not safe to repeat. A lost connection uses up one try of
the step that was running, and if none is left, the Sequence fails. If the database, a check or a person
settles an Unknown step in it as *loaded*, a person then chooses, as for a [Function](platform-recovery.md#functions): run
the whole Sequence again, or mark it as done. If steps must not run twice, use *one transaction*
or an ordinary work table.

## Editing

- Drag steps in and out, wrap a selection, unwrap, or collapse. Open any container [full
  size](platform-proposal.md#in-place-and-full-size), as you can a Data Flow. Containers resize themselves.
- If a change would break a wire, hide a variable or alter when a step runs, Rune says so and offers a fix.
- **Save as Blueprint** or **Save as Function** works on any container. A Data Flow becomes a Blueprint. The outer
  values it reads become inputs.
- To see rows at one step, use [**Try with 200 rows**](platform-designer.md#row-previews-while-designing).
- **Run just this container**, with sample values for what it reads. Its writes go to samples too, unless you choose **Use
  the real connections**. That button first lists every table, file, host and address it would change.
- **Switch off** any step or container outside a Data Flow, or the whole Data Flow, and what follows runs as if it had
  succeeded, as in SSIS. A Data Flow that reads its Stage is skipped too. If something reads its result, you supply a
  value. The deploy screen lists everything left off, and what still runs after it, such as a step that [saves how far a
  load got](platform-executions.md#keeping-a-value-between-executions).
