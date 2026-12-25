# Machines and deployments

Part of the [platform proposal](platform-proposal.md). Status: settled are that Rune stands in for Ansible and deployment
tools, and that the runner is off until you turn it on for a group of hosts. The detail is for discussion.

Rune can stand in for Ansible and for deployment tools, with four additions: targets,
*desired-state* steps (you say how the host should end up, not which commands to run), *rollouts* (a change that goes out
to a few hosts at a time) and an optional small **runner**. Graphs, approvals, history, secrets and recovery stay the same.

## Why it can be faster

Ansible packs each task as a Python program, sends it, and starts Python to run it, for five hosts at a time unless tuned.
Rune's logic stays on the worker, which keeps its connection to a host open between steps. Hosts need neither Python nor
.NET. With the runner turned on, the worker sends it a batch of small typed operations and streams the results back.
Without it, each operation is a command of its own. That is probably slower, and by how much is not measured.

A trial version of the runner that edits files was 2 to 3 MB, and a minimal one started in 1.4 ms on Linux and 21 ms on
Windows. The real one will be larger.

**What we can honestly claim today:** less connecting, copying and process starting. Installing a package takes as long
as it takes. I would publish no multiple until one 50-step job, on 1 to 100 hosts at three network delays, beats a
*tuned* Ansible, Mitogen and pyinfra. It must also say whether the runner was used. For deployments, the saving is a
warm worker and no agent on each machine. Compilers and tests run at the same speed as today.

## How it works

- **Targets.** Each environment has one [list of machines](platform-targets.md), with groups and values. A graph names
  what its project asks for, such as `web`, and the environment fills that with a group. It freezes when an execution
  starts. An empty group stops the start, and so does a [found list that has become much
  shorter](platform-targets.md#lists-that-fill-themselves).
- **For each target** is a container on the canvas, with batch sizes such as 1, then 10%, then the rest. Numbers and
  percents may be mixed, and a percent is rounded up to at least one host. The hosts of a batch run at the same time,
  unless `at-once` allows fewer.

  - **After each batch,** the last one too, it runs the health check you drew, and says so if there is none. With *Keep
    going*, it also runs after a batch with an unknown host, which counts as failed.
  - **Stop after this batch** is a button while it runs.
  - **For an approval between batches,** add `approve-next role="Operator"`. It asks someone with that role before each
    next batch, but not after the last. While it waits, the execution [gives its shared limit
    back](platform-events.md#one-at-a-time).
  - **It stops at the first failed host,** as in [any For each](platform-containers.md#when-something-fails), unless you
    set a limit. With `limit=2` it stops at the third host that has failed, is unreachable or is unknown. It also stops if
    the health check fails, or if no host in a batch succeeded.
  - **A retry** skips the hosts that are done, takes the failed ones first, and runs the check again before it goes on or
    ends.

  To record which version each machine got, put the call in an [Install
  version](platform-builds.md#installing-a-version) container, which this sample leaves out:

  ```kdl
  for-each-target host in=web id=t5b2r {
    batches 1 "10%" "rest"
    keep-going #true limit=2
    step install call="./switch-shop.blueprint" ref=b3h8wq id=s6e1n {
      set shell from=host.shell
      set app from=version
    }
    after-batch {
      step answers tool=wait.ready id=w9c4t {
        address "https://shop.example/health"
        limit "2m" then=fail
      }
    }
  } // host
  ```
- **The runner** is one signed native program, built only by Varia. You turn it on with a line on a group in the [list of
  machines](platform-targets.md), such as `runner folder="/var/lib/varia" remove=after-each`. Until then it is off and
  never used. The setting says what is copied, where to, and when it is removed: after each execution, or never if you
  keep it there to skip the copy. Each execution that removes it uses a folder of its own under that path. A kept copy is
  started only if its hash is right and no ordinary account can write to it or its folder. If Rune cannot remove it, the
  execution lists it as still owed. With the runner off, steps use only what the host already has: SSH and its shell, or
  PowerShell.
- **[Connections](platform-access.md).** SSH from any worker. For Windows hosts without SSH, a Windows worker uses
  PowerShell remoting with Kerberos.
- **For hosts that no worker can reach,** a person installs the runner there as a small service that calls out. The
  command first lists the service, folder and account it makes. The runner joins the Varia Server [as a worker
  does](platform-workers.md#adding-and-removing), with a token that works once and the server's fingerprint. The token is
  for one name in the list of machines, and only someone who may change that list can make it, after a [fresh
  sign-in](platform-servers.md#what-needs-a-fresh-sign-in). The runner then has a key of its own, so it can speak only for
  that host. It takes operations only from that server, which passes them on from the worker. Rune never updates or
  removes it by itself.
- **Your C# and Functions run on the worker**, because a small native program cannot load new code. They ask the host
  questions through a `Host` interface. An [extension](platform-extensions.md) returns lists of reads and operations,
  and the engine sends lists from independent steps together. The step shows how many round trips it costs. Code that
  must sit beside large local data needs a full worker there, which you install.
- **[Elevation](platform-access.md#running-as-administrator) is per step**, and off until the author switches it on. The
  deploy screen and the preview list each such step. Secrets never appear on a command line.

## Preview, then apply

A desired-state tool has three parts: **check** (returns the difference), **apply** and **verify**. The ready ones are in
[Host steps](platform-host-steps.md). A check writes nothing on the host, apart from the runner where you turned it on and
a refreshed [list of packages](platform-host-steps.md#packages), and the preview lists what it reads. Running every check
gives a real preview to approve.

**Run now** has a second button, **Preview**. It starts an execution that only looks. Host steps run their checks. Steps
that only read run too, such as Read facts, and a query, Command or web call marked *only reads*. A wait looks once, and
approvals are not asked.

**What does not run.** Any other step that could act and has no check, such as SQL, mail, a Function that acts or a
plain command, does not run and is listed as *not previewed*. If a condition needs a value that is not known yet, the
preview shows all its lanes and says so.

**Apply** on the preview's page starts a new execution with the same release, values and targets. A preview never counts
as a success of the job, or as a half-finished load, and its end starts no other job. It never cancels a half-finished one
either, and can run while the job waits for a person.

**A job can also be set to only look.** On a schedule it then reports drift, such as a change made by hand, without
repairing it. For such a job, finding nothing to change is a success. A difference opens an alert, which the
next clean look closes.

**More about previews:**

- A preview, and a job that only looks, show *secret changed* in place of any value that came from a secret. The author
  marks lines in existing files that hold secrets, and a file marked secret shows only that it differs.
- Apply checks each host again. It accepts the approved starting state or the approved end state, so an interrupted
  rollout can resume, and stops on anything else.
- A step that depends on an earlier change says "not known until step 3". The preview still shows what is already fixed,
  such as its path, package or service, and Apply touches nothing else in that step. If not even that is known, the step is
  listed as *not previewed*.
- A plain command must supply its own check, or it shows as *at least once* or *at most once*.

## Safety when things break

A machine has no transaction, so a host step can be **repeatable** but never **once**. How a file is replaced safely is in
[Configuration files](platform-config.md#writing-it-on-the-host).

- **After a lost connection, Rune only reads.** It tries to reach the host again for 2 minutes, unless you change *Look
  for up to* on the connection. The worker asks for [permission](platform-recovery.md) before each command, or each batch
  it sends to the runner, so Rune knows what may have been sent. It then looks whether the old command still runs, whether
  the host has restarted since, and what the step's check says. If another worker does the looking, this counts only once
  the old worker's own process is known to have ended, because a command may still be on its way. If that settles it, the
  graph carries on. If not, the step is Unknown, and what you chose on it decides.
- **"Restart if changed" is remembered.** Before a step changes something that a restart step names, Rune saves in its own
  store that the service still needs the restart you drew, and clears that only when the restart succeeds. Without this, a
  crash after the change and before the restart would leave the old configuration live behind a green run, which Ansible's
  own documentation warns about. The note belongs to the host and the service, so a later execution that reaches such a
  restart step does it, a fresh start included. Until then, previews and executions list it as owed.
- **These notes are kept per environment and name.** A machine has one set of notes, whichever group brought it into a
  loop. A host used without a list goes by the name of its connection. Two environments, two names for one host, or two
  Varia Servers do not see each other's notes.
- **Stop, a cancel and a time limit** send nothing more to the host. They do not kill a command that already runs there,
  because half an installation is worse than a late stop. The step ends when the command has ended. If that takes longer
  than the time that [cleanup lanes](platform-containers.md#when-something-fails) get, the step is Unknown. A **Command**
  step can be set to *end it* instead.
- **Finished means finished.** Package, service and container operations each state how to prove the system is done,
  because Windows Installer or systemd may still be working after the step's own processes have ended. A command that
  cannot prove it stays Unknown.
- **A lost connection may stop a command,** and the preview says so. If it must carry on, use the step **Run as a
  temporary service**. It makes a unit on Linux or a service on Windows, shows its name and account, and usually needs
  elevation. If Rune cannot remove it afterwards, the execution lists it as still owed.
- **What Rune itself left behind** is owed too: the runner, a temporary service, or the hidden new file of an interrupted
  replacement, which may hold a password. A new try of that step removes it first. If there is no new try, you
  remove it, and mark it as done on the [machine's page](platform-builds.md#a-page-for-each-machine). Do not remove an old
  file kept for a [check after the rename](platform-config.md#writing-it-on-the-host) until that check has passed, because
  the next try may put it back.
- **A reboot step** sends the reboot, waits for the host and checks that it is a new start. On Linux, Rune always compares
  the system's [boot id](https://man7.org/linux/man-pages/man4/random.4.html) for this, because the start time moves when
  the clock is corrected. The step does not look for other jobs that work on that host. Give jobs that share hosts a [shared
  limit](platform-events.md#one-at-a-time) of one.

## Deployments

One new thing is needed: the **artifact**, a built file identified by its hash and signed by the build worker that made
it, or [sent in](platform-builds.md#sending-one-in) by your own build system or a person. Build steps
that run any toolchain, on a build pool with a warm cache and no production identities, come in stage 6. Environments,
approvals and releases already exist. If an application needs a database change first, you draw both in your own graph, in
that order. Varia has no special tool for it. Rolling a release back changes only the Varia Server. Hosts change when you
run the rollout graph with the earlier artifact, and that cannot undo what a command or installer did.

Ready Kubernetes steps may come later, as an extension. Existing `ansible-playbook`, `dsc`, `tofu`, `terraform`, `pulumi`
and `kubectl` run as steps, using programs you install, so nobody has to rewrite playbooks to start.

## What I would leave out

- Running strangers' pull requests. That is a separate product with a separate security problem.
- A playbook-compatible language, network devices and bare-metal setup.
- Steps that create cloud servers. An extension could add them.
- Constant reconciliation inside a cluster, which Argo CD does well.

Not tested yet: real SSH servers (only [a small test server](platform-access.md#what-was-tested)), working without the
runner, whether reading a host is enough to settle a lost connection, hundreds of hosts, old Linux versions, Arm, and
surviving a disconnect on Windows.
