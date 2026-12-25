# Jobs, events and alerts

Part of the [platform proposal](platform-proposal.md). Status: jobs and events live in the control plane, in the style of
SQL Server Agent. The detail here is for discussion.

A **graph** says what to do. A **job** says when, with which values, and who is told. A graph never knows what started
it, so the author and the operator can each do their work without editing the other's.

| Thing | What it is | Who changes it | Where it lives |
| --- | --- | --- | --- |
| **Graph** | The work, with typed parameters | Developer | Git, then a signed release |
| **Event** | Something that can happen: *Nightly 02:15*, *Order file arrived* | Operator | Varia Server, per environment |
| **Job** | One graph, its values, the events attached to it, and its rules | Operator | Varia Server, per environment |
| **[Execution](platform-executions.md)** | One start of the graph, with the job, event and release that caused it | Nobody | History |

## Events

Add an event inside a job, or pick a shared one, like a shared schedule in SQL Server Agent. The buttons name the kind,
such as **Add schedule** or **Add webhook**.

Saving a change to a shared event lists the jobs it moves and offers **Only this job**, which makes a copy. An event
belongs to one project. That project can let others use it, but only its own operators can change, enable or disable it.

| Kind | Examples | Hands over |
| --- | --- | --- |
| **Schedule** | Readable rules or pasted cron, time zone, [calendar](platform-calendars.md) | Planned time, data window |
| **Webhook** | GitHub, Slack, Standard Webhooks, a shared token | Checked fields from the body |
| **File** | A file arrived and stopped growing | Path, size, modified time |
| **Message** | Messages waiting in a queue, or a new row in a table | How many wait, or the row's fields |
| **Job or graph** | A job finished, a graph finished loading a table | Outcome, table, window |
| **Rune** | A deployment, a [new version of an application](platform-builds.md#installing-a-version) accepted here, a lost worker, an alert opening | Details of each |

[Extensions](platform-extensions.md) can add kinds. Each kind has fixed, typed fields, so attaching it to a job is a
matter of matching names.

**A data window** is the period that one start covers, such as one day. A graph that needs one declares `parameter window
type=window` and reads `window.Start` and `window.End`. The start belongs to the window and the end does not, so read `>=
Start` and `< End`, and no row is missed or read twice between two windows. Both are `DateTimeOffset` values in the
schedule's time zone. For a column that holds plain local time, bind `window.Start.DateTime`. For one that holds UTC, bind
`window.Start.UtcDateTime`. With plain local time, let windows begin on the whole hour and last at least an hour.
Otherwise rows of the hour that comes twice in autumn can be missed or read twice. In the schedule you type where the
first window begins. If you start the graph by hand, it asks for the window, like any other value.

For a plain date, such as in a file name, declare `parameter day type=date`, and let the job fill it from the planned
time.

**An event only looks**, and shows what it reads and how often. Moving a file or taking a message is a step in the
graph.

- **Files:** names, sizes and modified times in a folder that you name inside one of the project's connections, never
  outside it. That can be a share, SFTP, FTP or FTPS. Cloud storage follows when it has a [file
  store](platform-files.md#sftp-ftp-and-file-stores). A file counts once for each path, size and modified time, so
  `orders.csv` can come every day. Rune remembers what it has counted until the file has been gone for 7 days, because a
  network drive that is not mounted looks like an empty folder. To load a file that you put back sooner, use **Deliver
  again**. A folder that does not answer does not count as empty. When you add or copy a file or table event, or change
  where it looks, you choose whether what is already there counts.
- **Tables:** a table or view you name, with the column that shows what is new. You cannot type SQL here, because nobody
  approves an event. If you need a query, make a view, or let a schedule start a graph. A row that commits late, below a
  value already seen, is missed. A `rowversion` column [can avoid this](platform-executions.md#finding-what-has-changed).
  With any other column, do not count on one start per row. Let the graph find what has changed, and add a schedule that
  catches the last rows.
- **Queues:** only that messages are waiting, and how many. RabbitMQ comes first, as an
  [extension](platform-extensions.md) that proves the interface. The graph takes them in a loop with **Take messages**,
  and **Complete messages** after its work is done. A queue hands an unfinished message out again after a while, so load
  by the message's id, or rows can double. After a failed execution the event waits a minute, then twice as long each
  time, up to an hour, so that one bad message cannot start the job without end. The event happens again only if messages
  still wait when the job is no longer busy.

## Jobs

A job runs **one graph** or Function, not a list of steps as in SQL Server Agent. So all the logic that runs is in Git.
When work has several parts, the order is drawn in the graph.

For a single script or program, *New job* offers **Run a SQL script** and **Run a program**. You fill in one form, and
Varia makes the one-step graph in a project you pick. It is an ordinary graph, so it is released and signed like any
other, and can grow later. The job is sent with that release, and both take effect together.

- **Values.** The job can set each graph parameter, except an [address](platform-servers.md#which-values-are-addresses).
  Otherwise the environment's value applies, then the default from the project or the graph. A parameter can be a
  connection, picked from those the environment offers to this project, or a [list of
  them](platform-containers.md#loops-for-big-and-wide-work). So one graph can serve twelve customer databases, with twelve
  jobs, or with one job whose graph loops over the list. Each attached event can replace a value of the job with a fixed
  one or with one of its own fields. Every event must fill the required ones before the job can be enabled. A graph can
  limit the values it accepts, with a list or with one condition in C#, and the worker checks them.
- **Several events.** Any attached event starts the job. An event group, *all of these for the same day*, is itself an
  event, and happens once for each day. It belongs to one project, and other projects must allow the use of theirs. A
  schedule or job counts for its planned day. For a file or webhook you say where the date stands, such as in the name,
  because it may arrive after midnight. The event page lists days that are not complete, and files that came again for a
  day that has already happened. Those start nothing until you press **Deliver again**.
- **Conditions are a short form**, such as *path ends with .csv*. Logic belongs in the graph, which can end
  early as *nothing to do*.
- **Rules:** time limit, retry and the wait between tries, what each event does when the [job is busy](#one-at-a-time),
  which [targets](platform-targets.md#run-only-on-some) it uses, whether it [only
  looks](platform-automation.md#preview-then-apply), what follows a [half-finished
  load](platform-executions.md#after-a-half-finished-load), which [other jobs it needs](#jobs-that-need-other-jobs), *not
  after* and *finish by* times, who is told.
- **Time limit.** The form suggests 12 hours for a new job, and you can change or remove it. Time in a [Wait
  step](#wait-partway-through-a-graph), or waiting for a person, does not count, because each wait has its own limit. A
  SQL step has no time limit unless you set one. Rune also alerts when an execution takes more than twice its usual time
  and at least 5 minutes more.
- **Automatic retry** is off for a new job. A lost worker or server does not need it, because the same execution
  [carries on](platform-workers.md#how-work-reaches-a-worker), unless a result is unknown and [the step asks a
  person](platform-recovery.md). If steps retry too, the form shows the most times one step can run, such as *up to 9
  times*.
- **By hand.** Run now, with the values shown first, or book a single start. **Run for past days** appears only if the
  graph reads a data window. If the last step sends something out, such as a file to a partner, the form warns that they
  get it again.
- **No owner.** A job uses its environment's connections and worker account, so it keeps running when the person who
  made it leaves.

### One at a time

**A job runs one execution at a time**, as in SQL Server Agent. If you want the same graph to run with two
configurations, set up two jobs. They can run side by side.

A job is busy until its execution has ended. An execution that has nothing left to do except wait for a person to settle
an unknown result counts as a half-finished load, not as busy. After a [half-finished
load](platform-executions.md#after-a-half-finished-load) the job is busy only if you chose to wait for a person, and a
[preview](platform-automation.md#preview-then-apply) can still run.

**You choose what a start does when the job is busy,** separately for each event attached to it:

| Choice | What happens | Suggested for |
| --- | --- | --- |
| **Skip** | Recorded as skipped. The next one runs as planned | Schedules, as in SQL Server Agent |
| **Wait, every one** | They run in order of arrival | Files, messages, webhooks, and schedules with a data window |
| **Wait, only the latest** | The newest waits and the others are recorded as skipped | Work where only the current state matters |
| **Cancel the running one** | The running execution is stopped, whoever started it, and the new one goes next | Refreshes, and work that must never hold up the next |

While the job waits for a person nothing is running, so *Cancel the running one* then behaves as *only the latest*. A
start that waits for [other jobs](#jobs-that-need-other-jobs) does not make the job busy. If the job is busy once its
needs are met, it goes next.

**A missed start is a separate choice.** A start is missed when the server was down, or the job or the event was
disabled. The choices are to run every one, only the latest, or none. For a plain schedule Rune suggests *skip* when
busy but *only the latest* when missed, so a short server update at 02:15 does not cost you the night's load. For files,
messages, webhooks and data windows it suggests *every one* for both.

If a missed start on a plain schedule is already past its *not after* time, it does not run, and an alert says so.
Otherwise a heavy load due at 01:30 could begin at 09:00, as people start work. The form therefore shows that time when
you create a schedule, and suggests two hours after the planned one. You can change it, and you can choose to run it
anyway. Files, messages, webhooks and data windows always run, because skipping one would lose data. A missed start from
[Start job](#start-a-job-from-a-graph) is treated like a file. Each missed booked start runs too, unless it is already
past its *not after* time. Then an alert says so.

- **After a cancel, the new execution starts [completely fresh](platform-executions.md#after-a-half-finished-load),**
  even if the job otherwise waits for a person. The canceled one can still be retried only if the job is set to *Leave
  it and start fresh*. For separate work, such as one file each, the form warns that the canceled file stays half done.
- **If one job is canceled three times in a row,** an alert opens, because its executions may never get to finish.
- **What a person starts** is never skipped. **Run now** on a busy job asks: wait, or cancel the running one. After a
  half-finished load it offers **Retry** first, and says if a new start would cancel that load. A **Retry** goes next,
  but still waits if a [needed job](#jobs-that-need-other-jobs) may have left tables half loaded. A person can start it
  anyway. A booked start or **Deliver again** waits its turn. Past days run one at a time, after everything else. They
  are one item on the job page, with progress and a button to stop the rest.

A start that waits is not an execution yet. It keeps the event's own values and its planned time, from which Rune fixes
what it needs, and gets its number, release and job settings when its turn comes. So a fix you deploy meanwhile applies
to it.

An execution that waits three days for an answer is still running, so the job stays busy. The job page says so and shows
how many starts are waiting or were skipped. Canceling the execution withdraws the question. A **shared limit**, such as
*at most four loads against this server*, counts across all jobs. The project gives it its name, and each environment its
number. If two jobs must not run together, give them a shared limit of one.

**Waiting costs nothing.** A graph that waits for an answer or a time is saved and uses no worker. A Function that waits
stays in its worker's memory but gives up its place there, so put long waits in a graph. A limit on a step is held only
while the step works. A limit on a job is held until its execution ends, also while it waits for a file, a time or its
next try, **except while the execution only waits for a person,** such as for an approval or to settle a result. Then it
gives its place back, and takes one again before it goes on, after a wait if none is free. Meanwhile another job may work
on the same thing, so the approval screen names the jobs that did. If two executions wait for each other, Rune fails one
and says why.

**If starts arrive faster than the job can finish them,** let the graph take a list. It then gets everything waiting in
one start, up to a number you set, and loops over it, several at once if you like.

**If each piece waits for days** for an answer, use two jobs. The first sends the question and ends. The answer arrives as
an event, such as a webhook, and starts the second.

### Start a job from a graph

A step called **Start job** starts another job in the same environment and carries on at once, like
`sp_start_job` in SQL Server. Use it for work that should live apart, with its own history, alerts and retry. If you
want the result, or need to wait, [call the graph](platform-executions.md#calling-a-graph) instead.

- **It counts as an ordinary start.** It fills the job's parameters, waits its turn if the job is busy, and is held if
  the job is disabled.
- **It happens once.** The server saves the start together with the step's result. So a lost reply starts nothing twice,
  and a retry that picks up after this step does not start it again. A retry starts it again only from the top, or
  where it [repeats finished work](platform-executions.md#retry).
- **It finds the job by its name** in that environment. The deploy screen warns if there is none, and renaming a job lists
  the graphs that name it.
- **A job in another project** must allow it, as with a shared event.
- **You can see the link from both sides.** The other job's page lists the graphs that start it, and its history names the
  execution that did.
- **If one job should always follow another,** use an event on that job. Start job is for when the graph decides, for
  example only when new rows arrived.

### Jobs that need other jobs

*stage_sales* and *stage_deps* start at 01:00. *stage_combo* starts at 01:30 and reads what both of them load. In SQL
Server Agent it starts at 01:30 even if one of them is still running, loads part of the data, and shows success.

In Rune, *stage_combo* lists the jobs it **needs**. If both have succeeded at 01:30, it runs at once. If not, it waits
until they have.

**Which execution counts** is worked out and shown as a sentence: *Tuesday 01:30 needs stage_sales from Tuesday 01:00*.

| The needed job | What must have succeeded |
| --- | --- |
| Has a schedule, or follows a job that has one | Its last start that was due before this job's due time, or at the same time. A later start counts too, unless this job's next start needs that one. With several events, you pick which one counts |
| Works on data windows, as this one does | Every window that overlaps this one, however it was loaded: *22 of 24 hours done* |
| Starts from files or messages | Every file or message that arrived since the due time of this job's last success. If none arrived, this job waits for the next one |

Or accept *any success in the last 30 hours*, even if a newer execution failed.

- **What counts.** If *stage_sales* fails at 01:20 and a retry succeeds at 02:10, *stage_combo* starts at 02:10. *Nothing
  to do* is a success, and so is *Succeeded, 1 error caught*. To prevent that, end the Catch with an [End
  step](platform-containers.md#when-something-fails) set to *failed*. A later **Run now** counts if it used the same
  values. Past days count only for their own window. A start that was skipped, canceled or never made does not count.
- **Half-loaded tables.** If a needed job is running again, or its newest execution failed, the start waits. So does a
  **Retry**.
- **Hold them while this one runs** (suggested). Once all are done, their next starts wait, and are never skipped, until
  this job has finished, automatic retries included. A half-finished load that waits for a person does not hold them.

**If they are late,** the job's *not after* limit decides. The form suggests 2 hours:

| At 03:30, with an alert | What happens |
| --- | --- |
| **Keep waiting** (suggested) | If someone fixes *stage_sales* at 08:40, *stage_combo* starts then |
| **Skip** | This start is recorded as skipped |
| **Start anyway** | The execution, and any that build on it, are marked *without stage_sales* |

For the last two, server downtime and maintenance do not count towards the limit of a start that was already waiting.

- **The next start takes over.** When the same event is due again, the new start replaces the waiting one, and the limit
  keeps running. With *Wait, every one*, each start waits for its own needs.
- **By hand.** A waiting start has two buttons, **Start now** and **Skip**. **Run now** shows which executions count,
  and if one is not done, asks whether to wait.
- **You can see why.** The job page says *Waiting for stage_sales, which failed at 01:20*. In a chain, one alert names
  the first late job and all behind it.
- **Changes are checked.** Rune refuses a circle, also one that goes through an event or an event group. Saving a schedule
  shows each sentence it changes in the coming year, and warns if a job would then use the day before's data. Disabling a
  needed job, or the event that starts it, asks whether the others wait (suggested) or go without it.
- **One environment.** A job can need jobs from other projects, which must agree to be held, but not on another server.

**Needs or an event?** Use an event, *all of these have finished*, to start as soon as the others are done. Use needs
when the job has its own time. If the three always run together, one graph that calls all three is simpler.

In a simulation of 12,000 nights with frequent failures, *stage_combo* started by the clock ran on incomplete data 5,845
times, and with needs never.

### Wait partway through a graph

A **Wait** step holds the graph until something is true. SSIS needs a script or the [WMI Event Watcher
task](https://learn.microsoft.com/en-us/sql/integration-services/control-flow/wmi-event-watcher-task).

| Wait for | Goes on when | Gives |
| --- | --- | --- |
| **Time** or **span** | It is 06:00, or 20 minutes have passed | |
| **File** | One matching file, or the number you set, has stopped growing | The list of files |
| **Table** | Your query returns a row | That row |
| **Queue** | Messages are waiting. **Take messages** then takes them | How many |
| **Callback** | The outside system [calls the address](#what-you-can-rely-on) | The checked answer |
| **Ready**, in stage 4 | A port or a web address [answers](platform-host-steps.md#the-first-version) | |
| **Approval**, in stage 4 | A person you named, or someone with the [role](platform-servers.md#permissions) you named, signs in again and approves. A refusal fails the step | Who approved, and when |

```kdl
step prices tool=wait.file id=w4k8s {
  connection partner-drop
  path value=#"$"in/prices-{day:yyyyMMdd}-*.csv""#
  at-least 3
  unchanged-for "1m"
  look-every "30s"
  limit until="07:00" zone="Europe/Oslo" then=fail
}
```

- **It only looks,** like the event of that kind. Only the look itself uses a worker.
- **A file that is already there counts.** Put the date in the name, or set *modified after*. Otherwise yesterday's file
  ends the wait.
- **06:00 means the first 06:00 after the planned start.** A job due at 05:00 that starts at 06:10 goes on at once. If you
  press **Run now** at 10:00, the first 06:00 is tomorrow, so the screen shows that date before you start.
- **Every other wait has a limit,** a span or a clock time. The form fills in 4 hours. Then the step fails, or the graph
  carries on and an If reads `prices.TimedOut`.
- **A look that fails** is repeated until the limit.
- **After a server restart** Rune looks again, for as long as *unchanged for* takes, before it applies the limit. For a
  callback, time without a server does not count.
- **A retry** keeps the result of a wait that succeeded. One that ran out gets its full span again, or one last round of
  looks, as long as *unchanged for* takes, if its clock time has passed. A callback keeps its address, so an answer that
  came too late is still found. If a wait that had succeeded runs again, it gets a new address.

**Keep the limit below the time between starts,** because the [job stays busy](#one-at-a-time) while it waits.

If there is nothing to do until the file comes, use an event on the job instead. But a file event warns nobody if the file
never comes, so for a file that must be there by 07:00, use a schedule and then a Wait.

**For extension authors:** an event kind supplies one method, *look once*, and Wait uses it too. It gets the state from
the last look that worked, and gives back what is new and the next state. The core saves both together with the starts.
Its panel has Choices, Describe, Check and a **Look now** button.

## One place to look

### What needs you

**What needs you** is the only list of things to do. It is a view over alerts, waiting steps and everything that waits for
an approval: releases, connections, addresses, built files, extensions, and saves that need [a second
person](platform-servers.md#a-second-person). It covers every server you are signed in to, and stores nothing itself.

- **The order:** first what cannot be seen, such as a server that does not answer, then whatever runs out soonest. You can
  also sort by the newest or by project.
- **The number in the title bar** counts what you can act on. The list also shows what waits for somebody else.
- **[All servers](platform-servers.md#several-servers-at-once)** shows a number per environment and opens this list.
  **[Alerts](#alerts)** is the record behind it.

### From a job, a graph or a server

- **Every job shows one sentence:** *Runs next at 02:15 tomorrow*, or *Will not run: disabled by Kari until Monday*, or
  *Waiting for stage_sales, which failed at 01:20*. A job also says when someone has since repeated work it relied on,
  and offers **Run now**.
- **"Why didn't it run?"** is a question the job page answers. Each event shows what each job did with it: started,
  waiting (and for which job), replaced by the next start, not started because something was disabled, skipped (and by
  which rule), or failed to match. If no reason was recorded, the page says so and never guesses. A person can deliver any
  of them again, to one job they pick. If it already started that job, Rune offers **Retry** first, because delivering
  again starts from the beginning.
- **A timeline** shows what will run and what did, across jobs, so clashes are visible before they happen. Dragging a
  planned start only fills in the schedule form. Saving that form lists what moves.
- **From the graph,** a *Used by* panel lists the jobs that start it and the graphs that call it in each environment, when
  each job runs next and how it last ended. The file tree shows a last result only if it failed, is unknown, waits or
  runs, and only while you are signed in to that server.
- **A deployed graph without a job** is listed as such, so nobody assumes that deploying scheduled it.

## Enabled and disabled

Every job and every event has its own switch, as in SQL Server Agent.

| You disable | What stops | What carries on |
| --- | --- | --- |
| A **job** | Everything that would start it, including its automatic retries and starts still waiting their turn | Executions already running, a person's **Run now** or **Retry**, and other jobs that use the same graph. |
| An **event** | Every new start from it, for every job | Starts from it that already wait, and those jobs' other events |

**The switch first lists what it affects.** For a job, it can also stop what is running. If other jobs need a job that you
stop this way, it lists them and asks whether they wait or go without it until it is enabled again.

To stop an event for one job only, remove it from that job. That is an edit, and what arrives meanwhile is not kept for
that job.

- **You can give an end:** *disabled until Monday 06:00*, with a reason. Without one it stays disabled until someone
  enables it.
- **Every arrival is recorded,** even while its job or event is disabled. Before you enable it, Rune shows everything
  that would start, such as *12 files arrived, 5 schedules were missed*, and asks: run them, or leave them. Each event's
  own choice is already filled in. If you set an end time, you answer when you disable it. Rune records that a file
  arrived, not a copy of it, so if a file was replaced before its start, whether the job was disabled or busy, only the
  newest one runs, once.
- **Disabling is not an edit.** It needs no second person, because it may be 03:00, and makes no new version, but it
  stands in the same list of changes. It is recorded with who and why. A deploy, an undo or a copy from another
  environment never changes it, and copied and imported jobs arrive disabled. A job that you make in the form is enabled
  when you save it, as in SQL Server Agent, unless you untick that or a required value is still missing. The form then
  says so.
- **It cannot be forgotten.** If a disabled job or event holds back something that was expected to run, an alert opens,
  unless there is both a reason and an end date.

**Maintenance** is separate, and covers a whole environment, now or for a booked window. Executions already running
finish. Executions waiting for an answer, and starts waiting their turn or for another job, stay waiting. Nothing else
starts except a person's **Run now** or **Retry**, after a warning. When maintenance ends, each start that was held
follows its event's choice. It keeps its planned time, so it still waits for the [jobs it
needs](#jobs-that-need-other-jobs). It changes no job's switch, so afterwards everything is as it was.

## Changing things safely

Jobs, events and [plain values](platform-servers.md#changing-a-setting) are not part of a release, so changing a schedule
never needs a deploy. They still get the same care:

- **Every save is one numbered version** of the environment's jobs, events and plain values, whether it touches one job or
  forty. If someone else changed the same job meanwhile, Rune shows both changes instead of saving over theirs. It has
  who, when, why and a diff. It can be undone as a whole or per job. Each execution records the version, event and release
  it used. If the environment [asks for a second person](platform-servers.md#a-second-person), they approve the save as a
  whole.
- **Deploys check the jobs.** A deploy or rollback stops if a job would no longer fit, or its graph is gone, and names
  the jobs. You fix, disable or delete them in the same step, and both changes take effect together. A rollback offers
  the values each job last used with that release.
- **A job follows its graph** through renames and moves, by the graph's permanent id.
- **Deleting a job** first lists the graphs that start it by name, and what is lost: starts that wait, and executions that
  could still be retried or have an unknown result. It is refused while an execution runs or another job needs this one. A
  new job with the same name knows nothing of the old one.
- **Moving to another environment** copies the chosen jobs and events, matched by permanent id. New ones arrive
  disabled, with a warning if a job there already runs the same graph with the same values. For existing ones, you see
  each difference and choose which to take. Whether they are enabled, webhook addresses, secrets and who is told are
  never changed. A job cannot be copied to where its graph is not deployed, or where a job it needs is missing and not
  copied with it.

### Copies in Git

[The server always owns](platform-servers.md#who-owns-what) its jobs and settings, and a file is only a copy. **Export**
writes an environment's jobs, events, calendars, alert rules, lists of targets, connections and values as text files in
one style, all of them or the ones you pick. Secrets, access and history are never in them.

**Import** brings them back, to the same server or a new one:

- **You see every difference first** and choose what to take. The import is one version, and can be undone.
- **It gives no extra rights.** You need the same rights as for editing by hand, and a second person approves it if the
  environment asks for one. What is imported counts [as if it was typed](platform-servers.md#changing-a-setting): a
  changed connection or address waits for its approval, and the rest counts from the next start.
- **New jobs arrive disabled.** Whether a job is enabled is in the file for you to read, but an import never changes it.
- **A job that is missing from the files is left alone** and listed. Nothing is deleted unless you choose it.
- **If the server changed since the export,** Rune shows both changes, instead of putting the old value back silently.

**Compare** shows where the files and the server differ. All three also run from the command line, as `rune ops export`,
`import` and `compare`.

## What you can rely on

- **Each time an event happens, it starts each job at most once**, even if a server dies in between. A retry is a new
  execution for the same event, and does not count as another start. Only a person can start it again, with **Deliver
  again**. The decision and the start are saved together. In 150 kills on SQLite, 3,934 events gave exactly 3,934
  executions. PostgreSQL still needs the same test.
- **A repeated webhook is the same event** when the sender gives an id. If it does not, the event page warns that
  repeats may start twice.
- **An execution can wait for an answer.** A wait step makes its own key and callback address, valid until the
  [wait](#wait-partway-through-a-graph) has succeeded or can no longer be retried. You send these with the outside job.
  The callback wakes that execution, even if it arrives early, and never starts a new one. The wait can name a step that
  stops the outside job, for Stop, cancel and time limits. Without one, the execution says that the outside job may still
  be running.
- **Loops are caught.** Each execution records what caused it. A job is not started by executions it caused, or by files
  they wrote, unless you allow that, and a chain of more than 50 starts stops with an alert. You can change that number.
  Loops through outside systems cannot be traced, so a job also alerts when it starts more often than a limit you set.
- **Never started is a failure too.** Rune works out what should have started from the schedules themselves, not from what
  its scheduler planned. A job that was never enabled raises no alert. If a start is skipped because the job was busy, an
  alert opens at once for a schedule that runs once a day or less often, and otherwise after three in a row.
- **Too many waiting starts.** An alert opens when more than 100 starts wait for a job, or the oldest has waited longer
  than you allow. Rune never drops a waiting start for either reason. One that passes its *not after* time while it waits
  still runs, with an alert, unless you chose to skip it. For one that waits for other jobs, [your choice
  there](#jobs-that-need-other-jobs) counts. The job's time limit and *finish by* time warn you about an execution that
  hangs.

## On your own computer

There are no jobs on a laptop. You run the graph with values you type, or with a saved sample event, or with a real event
from the server if you may see its data. To test the event itself, use a job in a development environment. [More about
running there](platform-designer.md#running-on-your-own-computer).

## Schedules and webhooks in detail

- **Time zones.** The editor previews the next runs, including clock-change days. A daily schedule runs once each local
  day: at the next valid time if its own does not exist, and the first time if it comes twice. *Every 15 minutes* counts
  real minutes. Rune ships its own time zone data.
- **Spread** moves start times apart by a fixed offset, so everything does not start at midnight.
- **Webhooks in.** Each has a random address and a verifier. You register the address at the sender. Rune shows what to
  paste. It checks the signature, saves the event, then answers at once. The verifier also handles registration
  challenges, without which Slack and Microsoft Graph cannot connect.
- **Answering a webhook with the result.** If only one job uses the address, the event can wait a set time for the
  execution to end, and answer with its result. If the time runs out first, it answers *accepted* and the work still runs.
  Only someone with *See row data* can turn this on, or change that event or which job it starts while it is on.
- **Send a signed test** sends the webhook from Varia itself. It needs the same right as **Run now**, because it starts
  the jobs.
- **Private servers.** Let only the webhook path through your own proxy, or have a schedule ask the other system. Senders
  inside your network need neither. Later comes a small receiver outside your network that holds webhooks until the server
  collects them.
- **Webhooks out.** Notices are saved with the change that caused them, then sent at least once with a constant id and a
  signature.

## Alerts

A rule opens one alert per problem and closes it when the problem clears. A person can close one too. What can never
clear, such as a skipped start or a load that went in twice, is a new problem each time. Alerts with one cause, such as a
lost worker or a late job that others need, become one notice. An alert opening is an event, so a job can respond to it.

The **Alerts** page is the record: what was opened, who was told and when, and who answered. It is not a list of work,
because that is [What needs you](#what-needs-you). The bell in the app shows only the alerts that were sent to you.

**Who gets told** covers what a small team needs without another tool:

- **Seen it.** Someone marks the alert as theirs, so others know it is handled.
- **Pass it on.** If nobody responds in the time you set, it goes to the next person.
- **Quiet it** until a set time, so a known problem cannot be forgotten.
- **A weekly rota,** one per environment, with swaps for holidays.

Calls, texts and larger rotas stay with outside on-call tools, reached through a webhook. Mail rarely wakes anyone.

- **A dead server cannot report itself,** so Varia has [its own watchdog](platform-workers.md#if-the-server-dies).
- Mail and signed webhooks are built into the server, so "all workers lost" can still be sent. Teams and Slack come
  next, as [extensions](platform-extensions.md).
- **Setup asks for one address and sends a test message there.** Every alert goes to it until you choose someone else,
  also one that belongs to no job, such as a missed backup. Rune warns you while alerts have only one way out, because a
  mail server can be down too.

## Where things are kept

| Kind | Where |
| --- | --- |
| Events, executions, attempts, small results, alerts | PostgreSQL on the server. A laptop has no jobs, so it keeps only executions and attempts, in SQLite |
| Stages, captures, large results and event bodies | File storage, written before the row that points to it. Each attempt writes files of its own, so a late worker cannot change those of a newer one |
| Rows in flight | RAM. A sort, join or similar step above its memory limit [spills](platform-rows.md#the-everyday-row-steps) to the worker's disk, encrypted |
| Function variables not yet saved, delivered secrets | RAM only |

Attempts include each [permission to commit](platform-recovery.md) and its result. Values that must outlive an execution
are [your graph's own data](platform-executions.md#keeping-a-value-between-executions).

**A result above 1 MB moves to file storage.** You can change that size for an environment or a step, and the graph gets
the same value either way. A higher one makes PostgreSQL and its backups grow, and PostgreSQL holds [at most 1
GB](https://www.postgresql.org/docs/current/limits.html) in one field. Rows belong in a Stage, not in a result.

PostgreSQL and SQLite sit behind the same interface and the same tests. The SQLite file lives in local application data,
never in the repository or a synced folder.

### Cleanup and size limits

Cleanup runs every night from the first day. These are the values it starts with, and you can change every one:

| What | Kept for | Size limit | When the limit is reached |
| --- | --- | --- | --- |
| Execution records | 1 year | None | |
| [Detailed logs](platform-operating.md#step-logs) | 30 days | 10 MB per execution | Only warnings and errors are kept |
| Large results | 30 days | 50 GB | The oldest go first, then steps wait |
| Event bodies | 30 days | 10 GB | The oldest go first, then the sender is told to try again later |
| Captured rows | 30 days | 10 GB | The oldest go first, then new rows are not captured. The execution carries on and says so |
| [Stages](platform-executions.md#retry) | 24 hours after the last failure | 50 GB | Steps that write a Stage wait |
| [Built files](platform-builds.md#what-is-deleted) | 30 days, and the last 3 versions on each machine | 100 GB | New files are refused |
| [Backups](platform-operating.md#backup-and-restore) | 30 days | None | |
| Audit record | Until an administrator removes it | None | |

| Also a setting | Starts as |
| --- | --- |
| When cleanup runs | 04:30 every night |
| Rows kept to look at later | 200 per step |
| Alert when something nears its size limit | At 80% |
| Alert when the server's disk is nearly full | Under 10% free |
| Remove the oldest before their time when a limit is reached | On |
| When there is still no room, a step | Waits. It can fail instead |
| Remove leftover files | After 1 day |

- **Where you set them.** Times are set for an environment, and a job can have its own. Size limits are set for the
  server, because its environments share one disk. A time can be *for ever* and a size limit *none*. Setup suggests lower
  limits if the disk is small. Before you save a shorter time or a lower limit, the screen shows what the next cleanup
  would remove.
- **What is still needed always stays.** That is each job's last success and last failure, and whatever a running or
  waiting execution, a possible retry, an open alert or a release in use needs. The list of data windows that have been
  loaded stays too. This is the one rule you cannot switch off.
- **After the content of a large result has gone,** the execution still shows that the result existed and how big it was.
  **Run part of it again** and **Deliver again** are not offered where they would need content that has gone, and the
  screen says why. A backup keeps its copy until that backup is removed.
- **Finished work is never repeated for lack of room.** A step that has already run saves its result, even past the limit.
  The steps that wait are those whose last result was large.
- **Not every sender tries again** when a webhook is refused, so act on the alert that opens before the limit.
- **Leftover files.** If a worker dies between writing a file and saving the row that points to it, nothing uses that file.
  Cleanup removes it once it is old enough and the attempt that wrote it has ended. Cleanup itself deletes the row's
  pointer first and then the file, so a crash there leaves only another leftover.
- **An alert opens** if cleanup fails or falls behind. The Storage tab of the capacity page shows the use, limit, time and
  growth of each kind.
- **On a laptop** the same rules apply to its own files. Cleanup runs when Varia starts, at most once a day. The first
  rows of each wire are kept there for 7 days.

## Bad rows

This is your logic, not Rune's policy. Row steps have an error port carrying the row, the column, the reason and running
counts. You can fix and retry, send elsewhere, count, ignore, or stop at a limit that you write in C#, with `bad.Count`
and `bad.Share`. The added columns are `ErrorStep`, `ErrorColumn`, `ErrorReason` and `ErrorValue`, and for files also
`FileName`, `LineNumber` and `RawText`.

- **Nothing connected** to the error port means an unhandled error, as in any language. The step fails, and the nearest
  Catch around it may handle it.
- **Keeping the evidence** is a choice on each destination: *commit with the load*, or *keep even if the load fails*.
  Without the second, stopping a load at 5% bad would also roll back the table that says which rows were bad. Rows kept
  from a failed load do not count as a finished load, so a retry writes all bad rows again. Such a destination cannot also
  [commit together](platform-proposal.md#the-canvas) with the load, and the panel says why. Map the [attempt
  id](platform-executions.md#retry) to a column to tell the tries apart.
- Types, lengths and empty values are checked on the worker first. Other errors in a fast database load may name only
  the batch. **Find the row** is off until you choose it on the step. It tries the failed batch again in smaller parts
  and rolls each one back. That takes time and can use up identity values.
