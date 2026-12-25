# Workers and scale

Part of the [platform proposal](platform-proposal.md). Status: workers are part of the foundation, not something added
later. The detail is for discussion.

## One rule from the first day

**The server decides, workers do.** The server keeps the queue and the record of what happened. It never runs a graph. A
worker runs steps and keeps nothing that running work needs. For use after a
[restore](platform-operating.md#restoring-step-by-step), it writes a small list on its own disk and keeps it for 30 days:
each execution with its job and its data window or file, and each permission to commit with its result.

This holds even on a laptop. Varia starts a small local coordinator and one worker process, and they talk as a server and
a remote worker would. Both keep running when you close Varia, until no execution is left. If the computer restarts,
unfinished executions go on when you next open Varia. Time asleep never counts as lost contact. So going from one worker
to fifty changes a number, not the design, and a laptop runs the same engine as Production.

## How work reaches a worker

The server cuts an execution into **pieces**, and each piece runs on one worker. A piece is a step, a Data Flow, a whole
Function, or a Sequence marked [one transaction](platform-containers.md#one-transaction) or [keep one
connection](platform-containers.md#keep-one-connection). The steps inside a loop are pieces of their own, so its items can
spread over many workers. Conditions, loop lists and a [container's](platform-extensions.md#the-core-decides-and-saves)
choice of what runs next are C#, so a worker works them out too. If C# chooses a connection, any worker of the
environment works that out first, because the pool depends on it. The server checks each answer and saves it. Very short
pieces are handed out several at a time, so that asking does not take longer than the work.

1. A worker with free room **asks** for work. Free room means fewer pieces than you allow it, and enough memory and
   disk. The server never calls a worker, so workers need no open port.
2. The server picks a piece that this worker may and can run, saves that this worker now holds it (a **lease**) and
   hands it over. If that answer gets lost, the worker asks again and gets the same piece.
3. For its first piece of an execution, the worker fetches the parts of the bundle that it needs and lacks, starts a
   process and asks the server for the passwords that its pool may use. Later pieces of that execution reuse all three.
   While it works, it sends a signal every few seconds, and a Stop, a cancel or a time limit comes back in the answer.
4. It reports the result, and again if no answer comes. The server counts it once, and saves it together with what may
   start next.

- **A lost worker loses only its pieces.** Its leases end after five minutes without a signal, which you can change, or
  as soon as it restarts. Then other workers take the pieces. A worker [asks the server before each
  commit](platform-recovery.md), so one that comes back late is refused. If it already had permission and no result came
  back, the piece is Unknown. The old worker may still return with the answer. Otherwise what you chose on the step
  decides. That also goes for a Function that had already done something which starting over would repeat.
- **One bad piece cannot take down a pool.** If its worker or process dies three times, the piece fails. Pieces of one
  execution on the same worker share a process, so one can end the others. When that has happened, each piece that may run
  again does so in a process of its own, and only the bad one dies again. Before Rune ends a process itself, it gives
  pieces that already have permission to commit up to a minute to finish.
- **While the server is down, nothing new commits.** Nothing is canceled either. Workers carry on until they need
  permission to commit or to send something. One that waits for it holds its transaction and locks for up to a minute,
  unless you change that on the step. Then it rolls back, and the piece runs again later, unless it is a Function that
  had [already done something](platform-recovery.md#functions). For a four-hour load with one commit, that is four hours
  lost, so an update of the server first lists the loads that are running and lets you wait for them. What already has
  permission may finish, and is reported when the server is back. Workers start no new piece. Time when no server is
  running, or its database does not answer, does not count towards the five minutes.
- **No piece depends on which worker had the one before.** Rows move freely between the steps of one piece. Between
  pieces they go through a Stage in shared storage, and small results go through the server. Rune prefers a worker that
  already has the bundle, or an open connection to the host, but only for speed.

## Pools

A **pool** is a group of workers that can do the same things: same account, same network, same system. Every environment
has at least one. Give Production and Development pools different accounts. Setup asks for the account of each pool, and
warns if you let them share one. Pick one that your file shares and SQL Servers let in, such as a domain account. On your
laptop the same graph runs as you, so press [Test connection](platform-proposal.md#from-file-to-run) on the server before
the first scheduled run.

- **One graph can use several pools.** Read the factory's database with a worker inside the factory, keep the rows in a
  Stage, and load them with a worker beside the warehouse. A connection names the pools that can reach it, so the steps
  need not.
- **Rune checks before it starts.** The deploy screen says so if no worker in the pool has the driver, the system or the
  memory that a step asks for. It also names any Function or Data Flow whose connections share no pool, so that you can
  split it, for example with a Stage. If no worker can take a piece later on, it waits and an alert opens.
- **Fair shares.** When a pool is full, projects take turns for each place that becomes free, so one project's 500 files
  cannot keep another's nightly load at the back of the queue. A higher priority for some jobs within one project comes
  later. Running pieces are not interrupted, so a load that must start on time needs a pool of its own. Cleanup lanes, and
  a container's choice of what runs next, do not wait for a free place. A worker takes them on top of the number you
  allow. [Shared limits](platform-events.md#one-at-a-time) count across all workers.

## Adding and removing

- **Add one** with a single copied command. It works for a Windows service, a Linux service or a container. The command
  carries a token for one pool that works once and expires, and the server's fingerprint, so that the worker gives the token
  to no other server. The worker then has a signing key of its own. With it, it signs its requests and the encryption key of
  each of its processes, so nobody on the way can pose as it or receive its passwords.
- **Take one out** with **Drain**: it finishes its pieces and takes no more. The page shows what is still running, and
  you can stop the rest at any time. A stopped piece starts again on another worker, once the first has said whether it
  committed. If it cannot say, the piece is Unknown. A Function that had [already done
  something](platform-recovery.md#functions) does not start again by itself.
- **If a worker may be hacked,** press **Remove** and [sign in again](platform-servers.md#what-needs-a-fresh-sign-in). The
  server refuses it from its next request, and its pieces count as lost. Then replace the pool's joining key, if it has
  one, remove any worker that you do not know, and change the passwords that the pool uses. The machine still has the
  pool's own account, cloud identity, certificates and key files, so block or replace those outside Varia.
- **Updates start with the servers,** which accept workers one version older, and then drain as many workers at a time
  as you choose.
- **Grow and shrink by itself.** Rune publishes one number per pool, *workers needed*, which Kubernetes or a cloud
  scaling group can follow. It counts pieces that are running or could start now, not those held back by a shared limit.
  A worker that is told to shut down drains first, so allow it as long as your longest piece takes. Short-lived workers
  join with a key that admits them to one pool, until a date. Anyone who has that key can
  add a worker that receives the pool's passwords, so store it as carefully as a password.
- **See it.** The pool page shows what each worker runs, how full it is, and which limit is holding work back: workers, a
  shared limit, or the target database. It judges that from the workers' own timings: every load records how long it was
  reading, working and waiting for the target. If somebody changes a limit, the page marks that time and compares the next
  day with the one before. Adding workers to a slow target does not help, and the page says so.

## If the server dies

A server that is down cannot send an alert, and SQL Server Agent has the same problem. Varia offers two answers of its
own. You can use either or both.

**The watchdog tells you.** Workers already talk to the server every few seconds. Turn on **Watch the server** for a
worker on another machine, and it sends the alert itself, by mail or webhook, when the server stops answering.

- **It also notices a server that is running but stuck,** because the server answers *all well* only while the parts
  that start jobs and send alerts are working.
- **It says what it knows:** *rune-prod cannot be reached from worker-2*. From one machine, a dead server and a broken
  network look the same.
- **Planned work is not an alarm.** Before an update, the server tells the watchdog how long it expects to be away.
- **It needs the mail settings on that machine,** so use a mail account that can only send alerts.
- **A worker can be set to *only watch*.** You choose this on the server when you add it, and the server then gives it no
  work and none of your connections' passwords. So the machine with your Test server can safely watch Production, and the
  other way round.
- **It must be on another machine.** If everything runs on one, nothing is left to warn you, and the server page says
  *Watched by: nobody*.

**High availability keeps the jobs running.** Any number of server processes can share one PostgreSQL and one file
storage. None of them keeps anything else that another would need, so a worker can ask any of them, and one can stop at
any time. The others carry on and send the alert. To survive losing any one machine, the database and the file storage
must not depend on one machine either. Every server process needs the same [server key](platform-secrets.md#one-key). This
way of working is tested from the first server on, and the guided setup for it comes in [stage
5](platform-proposal.md#build-order).

## Later: jobs that run like a service

Some work never ends, such as emptying a queue all day. This is for later, and nothing is designed yet. A loop without
an end is the likely shape, because each step in it is already a piece that is saved. Nothing on these pages rules that
out, but the design must leave room for:

- **An execution with no end.** No time limit is forced today. A job runs one execution at a time, which suits a
  service.
- **History that stays small.** Today's cleanup waits until an execution has ended. A service needs its finished turns
  cleaned up while it runs, with their Stages and results.
- **Progress per batch.** Each turn commits, and [saves its
  position](platform-executions.md#keeping-a-value-between-executions), by itself.
- **A new release.** An execution stays on its release, so a service must stop between two turns and start again on the
  new one.
- **A changed password.** A worker fetches passwords once per execution today. A service must fetch them again.
- **Restarts.** Its pieces must stay short, so that a lost worker costs one turn and **Drain** ends.
- **Things that wait for an ending,** such as jobs that need it, a shared limit held by the job, and an alert that
  closes on success, need another rule there.

## What I leave out

- Moving rows directly between workers to join or sort very large sets. Use the database, or Spark.
- Workers that store results on their own disks for later pieces.
- A peer-to-peer design without a server. It is harder to explain, secure and repair.
