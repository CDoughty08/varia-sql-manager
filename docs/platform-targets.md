# Targets and their values

Part of the [platform proposal](platform-proposal.md). Status: the owner settled that environments, connections and
secrets belong to the Varia Server. The rest is my proposal. Nothing is built.

A **target** is anything that a graph does the same work for: a host, a database or a customer. All three work the same
way.

## The project says which values exist

This is in `rune.project`:

```kdl
targets web {
  value shell type=connection kind=host
  value address type=string
  value port type=int default=443
  value proxy type=string nullable=#true
  value tlsKey type=secret
}
```

A graph loops over `web`, for example with `for-each-target site in=web`. Each value is typed there, such as `site.port`.
Hosts use [For each target](platform-automation.md#how-it-works). Customers need only the ordinary For each.

## The environment holds the list

```kdl
targets web {
  set shell "ssh-deploy"
  group linux {
    set tlsKey secret="web-tls"
  }
  group frontend {
    member-of linux
    set port 8443
  }
  group oslo {
    set proxy "proxy.oslo.example"
  }
  target web-01 {
    member-of frontend oslo
    set address "web-01.example"
  }
  target web-02 {
    member-of frontend oslo
    set address "web-02.example"
    set port 9443
  }
}
```

- **The list belongs to the environment,** like a connection, so several projects can share it. The environment says which
  list fills a project's `web`: the one with the same name, unless you choose another. Each project checks it against its
  own declaration, and saving names the projects and jobs that use it. You need the right to change lists in every project
  that uses it.
- **There are no separate roles or tags.** To pick hosts for a start, a group without values does that job.
  A graph cannot name a group, because groups belong to the environment. For that, declare a value such as `role`, set it on
  the group, and use it in an If.
- **How to connect** is a value too. A step on a host names it like any other step does: `connection from=site.shell`. All
  hosts here share *ssh-deploy*, a connection on the server whose address is the variable `target.address`. For SSH, the
  [confirmed host key](platform-access.md#is-it-the-right-host) decides where it may be used. A database connection with a
  stored password lists its allowed addresses instead, and adding one asks for the password again.
- **Secrets** are names of secrets on the server. Plain text there is refused, and so is the password or key of a
  connection, because that is locked to its own address.

## Which value wins

**The closest one: the target, then its groups, then the whole list, then the project's default.** A group inside
another group is closer than the outer one.

**If two groups disagree and neither is inside the other, that is an error.** Say oslo also set port 8080:

```text
web-01: oslo says 8080, frontend says 8443 for port.
Set it on web-01, or put one group inside the other.
```

Ansible has [22 levels](https://docs.ansible.com/ansible/latest/playbook_guide/playbooks_variables.html), and between two
such groups the last in the alphabet [wins by
default](https://docs.ansible.com/ansible/latest/inventory_guide/intro_inventory.html).

A job or a person sets [parameters](platform-designer.md#where-a-value-comes-from), never a target's values. If one
customer must stay on an old version of your application, the graph says so: `customer.pinnedVersion ?? version`.

Click a value to see where it came from:

```text
 web-02   port
   Default        443     rune.project
   Whole list     -
   Group frontend 8443
   web-02         9443    <- used
```

## Checks, and what is fixed at the start

- **When you save the list or deploy,** a missing value, wrong type, clash, or unknown secret or connection is refused.
  A name that the project does not declare gives only a warning, because the next release may add it: *Did you mean port?*
  A new connection counts as unknown until it is in the project's live release, so release it first. Before a project's
  first release, a saved connection is enough.
- **When an execution starts,** the check runs again, and one error stops the start. If the loop is set to [Keep
  going](platform-containers.md#when-something-fails), only that target fails.
- **Then the targets and their values are fixed,** for this execution and its retries. Passwords are read fresh.

## Why the list is on the server

It could be a file in Git, as in Ansible. It is on the server because the connections and secrets it names are there, and
you can add a host or customer without a release. Using both would split the list over two places.

You edit it as a grid or as the text above. Like a job, it is not part of a release. Each save is a [numbered
version](platform-events.md#changing-things-safely) that you can undo, and a second person approves it if the environment
asks for that. [Export and Import](platform-events.md#copies-in-git) use a `.targets` file, so a team can review it in
Git. A person imports it, never a pipeline. On a laptop without a server, Rune reads that file from
your project.

**What you give up:** a saved change counts from the next start, without the approval that a
[release](platform-servers.md#deploying-and-who-may) needs. So whoever may edit the list can point a job at another host,
which then gets the passwords that the job sends there, unless a second person must approve. Saving the list needs a
[fresh sign-in](platform-servers.md#deploying-and-who-may). Rolling back a release does not roll back the list. Values
that Test and Production share are written twice, unless they are the project's default.

## Lists that fill themselves

A list can find its targets with a query or a Function. You name the project, its `.sql` file or Function, and one of its
connections. In that project you need the right to run a graph without a job, and *See row data*, because you choose what
runs and see the result. Rune uses its live release, so nobody can run new SQL by editing the list. This query reads your
customer table:

```sql
SELECT Code AS name, Country AS groups, DatabaseName AS [database], VatRate AS vat
FROM crm.Customer WHERE Active = 1;
```

A Function can run a command and return the list. Clouds and VMware come later, as extensions.

The query or Function runs on a worker when an execution starts, or when you press **Refresh**. Its values count as the
target's own, and a value both found and typed is an error. It can give names, groups and plain values, but never a secret
or a connection, because anyone who can write to that table could then choose which password goes where. **The catch:** a
found target still gets the secrets that its groups or the whole list set. So whoever can write to that table can add a
machine and be sent those secrets, unless its SSH host key must first be confirmed by hand. Type in the hosts that need
secrets.

**An empty list,** or one with less than half of the targets it had last time, stops the start and opens an alert. A
person can start it anyway, and you can change that limit or switch it off.

## One release for many customers

```kdl
for-each customer in=customers key="customer.name" id=t4k9m {
  at-once 4
  keep-going #true
  step load call="./load-customer.graph" ref=c5n8w id=s6b1w {
    set db from=customer.db
    set vat from=customer.vat
  }
} // customer
```

- **Databases on one server** can share a connection. Here `db` is one connection, set for the whole list, and its
  database is `target.database`. Inside a connection, `target` always means the target that the connection was taken from,
  also in a called graph.
- **A new customer** is one more target, or one more row in your customer table. If it is on another database server and
  the connection stores a password, allow that address on the connection first. That is a changed setting, so it needs a
  [release](platform-servers.md#deploying-and-who-may).
- **One failed customer** does not stop the others. Without `keep-going`, no new ones start.
- **A customer with three databases** is a group with three targets.

Octopus also [keeps customers' values out of the release](https://octopus.com/docs/tenants). I would not copy its [one
deployment per customer](https://octopus.com/docs/tenants/tenant-deployment-faq), its separate tags, or its
[non-deterministic ties](https://octopus.com/docs/projects/variables/getting-started) between values.

**The catch:** all customers in an environment get the same release.

## Run only on some

```text
 Run now: patch-web on rune-prod, Production
 Targets  [ All 40 | Not done (3) | Pick ]     oslo, not web-03
   [x] web-01    frontend oslo
   [ ] web-03    frontend oslo
 12 of 40 picked. Scheduled starts still use all 40.
```

Tick, or type names and groups. On the command line, use `--targets "oslo, not web-03"`.

- **A pick only narrows the environment's list.** An unknown name or an empty pick is an error.
- **One pick covers every list that the graph uses.** Pick only web-01, and a loop over the database hosts does nothing.
  The start screen says so.
- **It lasts for one execution and its retries.** For a lasting choice, set *Targets* on the job to one group. It stands
  beside the job's parameters.
- **The job still runs [one execution at a time](platform-events.md#one-at-a-time).**
- **`web.all` still holds every target,** so a configuration file that lists all nodes stays right.
- **A picked start counts as a success of the job only when every target that the job normally uses is done.** One that
  you leave out keeps the state it had. If it was done earlier with an older version, the [version
  table](platform-builds.md#which-version-is-where) shows that. Varia remembers each one that failed, is unknown, or was
  never reached because the loop stopped early. Until they are done, the alert stays open, and [jobs that need this
  one](platform-events.md#jobs-that-need-other-jobs) wait. A target that leaves the list is forgotten.

**Retry or Run now?** [Retry](platform-executions.md#retry) keeps the old values and picks up where each target stopped.
If a wrong value was the cause, correct it and run **Not done**, which starts those from the top.

To run part of a graph, see [Run part of it again](platform-operating.md#three-more-ways-to-recover) and [Run just this
container](platform-containers.md#editing).

## What was tested

A small C# prototype read the lists above and passed its checks for groups, clashes, types, secrets and picks. A real
server, lists that fill themselves and the screens are not tested.
