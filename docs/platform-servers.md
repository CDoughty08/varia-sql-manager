# Servers, sign-in and permissions

Part of the [platform proposal](platform-proposal.md). Status: for discussion. The owner asked for several servers at
once, as SQL Workbench already allows, and for a clear line between designing and operating.

## Two workspaces, one line between them

**Rune Engine**, the designer, needs no server: it edits, tests, builds and runs on a laptop. **Rune Operation**, the
control plane, always works on a Varia Server, where each save of a job or setting is a numbered version. Neither changes
what the other owns.

### Who owns what

The split is the one SQL Server people already know from SSIS and SQL Server Agent:

| | The project owns it | The Varia Server owns it |
| --- | --- | --- |
| **In SQL Server terms** | An SSIS project in Visual Studio | SSISDB environments and SQL Server Agent jobs |
| **What** | Graphs, Blueprints, Functions, Scripts, tests. The names, types and defaults of parameters and connections | Environments and their values, [lists of targets](platform-targets.md), jobs, events, calendars, alert rules, secrets, access, history |
| **Changed by** | Editing files, then a commit | Editing it on the server, in Varia or the command line |
| **Reaches the other side by** | Deploying a release | Never. It can be [exported to Git](platform-events.md#copies-in-git) as a copy, and imported again |

A project file never names a server. The two meet in five places, always with your own rights on that server:

1. **Deploy** a built release.
2. **Run or debug** unsaved work in an environment that allows it.
3. **Open the source** of an execution, exactly as it was deployed.
4. **Used by:** which jobs start this graph and which graphs call it, on the servers you are signed in to.
5. **Bring back a sample:** a recorded event or a captured batch, if you may see its rows.

## Several servers at once

Rune Operation shows a tree of servers, like Object Explorer. Each server holds one or more environments.

- **There is no current server.** A tab opened from one environment stays with it for as long as it is open, and shows
  its server, name and tag. Buttons that change something name the server: **Run on rune-prod**, with the environment
  added where a server has several. Alerts and mails say it too, because two servers can each have an execution 1234.
- **The server says what it is.** The name and the *Production* tag come from the server, so nobody can relabel
  Production on their own computer. The colour and nickname are yours.
- **Looking can span servers.** Search, compare, a timeline and the alert list show all of them, with an Environment
  column.
- **Changing cannot.** Every change goes to one environment. If you select jobs from two, the buttons are off and say
  why.
- **Servers never talk to each other.** They share no accounts, limits, jobs or events.
- **A missing server is never hidden.** Its rows stay, dimmed, with the time they were read, and their buttons are off.
  Its jobs may still be running. If the connection drops while you save, Rune says it does not know whether the change
  was saved, and checks when the server answers. Totals say *2 of 3 servers answering* instead of showing all clear.

**An environment is a real part of the server,** with its own jobs, connections, secrets, history and access.

The usual setup is [a server for each environment](#one-server-per-environment), such as Dev on host1, Test on host2, and
Production on a pair, host3 and host4. You can then rehearse an upgrade or a restore without touching Production. One
server for everything still works, if Production has its own workers.

### What a release is

SSIS can [deploy single
packages](https://learn.microsoft.com/en-us/sql/integration-services/packages/deploy-integration-services-ssis-projects-and-packages)
into a project, so the project on the server can be a mix that nobody built or tested as a whole.

In Varia you always deploy the whole project, but only what changed is sent. A bundle is a **signed list of parts**,
much like a Git commit. Each line has a path and a *hash*, a fingerprint of the content.

- **Deploying:** the desktop or pipeline sends the list, the server answers which parts it lacks, and only those travel.
  One changed graph out of 43 sends about one graph. The server checks each part against its hash.
- **Workers** fetch only the parts that a graph needs and they lack, and check them against the same list.
- **A graph's version** is the hash of its own files and everything it uses, without notes and layout, plus the
  compiler version. So history can
  say *load-customers, unchanged since release 9* while release 15 is live.
- **Compiled again:** the changed graph, and every graph that uses something that changed. Edit
  `clean-address.blueprint`, and the deploy screen lists each caller with *because of clean-address*. A new compiler or
  main engine version compiles everything.
- **Rollback** sends nothing, because the server still has the parts. A part is removed only when no kept release lists
  it.

### Deploying only some of the changes

`load-orders` is ready. `load-customers`, on the same branch, is half done.

**Varia makes a branch for you.** On the deploy screen, tick
`load-orders`. Varia starts a branch from the exact sources of release 14, takes over `load-orders` and the changed parts
it uses, and commits. It is then built and signed like any other release. This is the planned **Fix this release** button
with a list to tick. If `load-orders` needs a changed Blueprint that other graphs use too, the screen lists them first. A
file that both changes touched, such as `rune.project`, is merged by you.

### One server per environment

This is the main example: three separate installations that share nothing.

| Machine | Environment | Runs |
| --- | --- | --- |
| host1 | Dev | Varia Server, PostgreSQL, worker |
| host2 | Test | The same |
| host3 and host4 | Production, as a pair | On each: a server process, PostgreSQL (one main, one copy), worker |
| A small third machine | Production | The deciding vote on which database is the main one |

**From one to the next.** The desktop, signed in to both, reads the list from Test
and sends Production what it lacks. If no computer reaches both, export the release to a file and carry it. The file
holds every part, so it works on an empty server too. Each server then makes its own release with its own settings.

**Builders.** A builder is a Varia process that only compiles and signs, under an account of its own. Setting up the first
server makes one, which that server trusts for all projects. Your other servers can trust the same one. The desktop or a
pipeline sends it the project's sources and the packages that `rune.lock` names, and holds no signing key itself. So
nobody can deploy code that differs from the sources the approver sees, and the server needs no access to Git. The
commit's name is only stated by the sender. The project's own code, such as [rules](platform-designer.md#your-own-rules)
and tests, runs under another account, which cannot read the builder's key.

Trust is set up on each server. An administrator adds the builder's public key there and names the projects it may build.
If that is missing when you deploy, and you are an administrator signed in to both servers, the deploy screen offers to do
both for you, after a fresh sign-in. You first compare the key's fingerprint with the one on the builder's host, because a
hacked server could offer a key of its own.
Dev and Test can accept a builder's signature alone. Production also asks for a person's approval, unless turned off. If
Production insists on *Passed in Test*, it also holds the public key with which Test signs that statement.

**Settings.** Each environment has its own connections, values and pools. Before a deploy, the screen names every new
connection or parameter that has no value here.

**Which version is where.** One table: projects down, environments across, each cell with commit, date and *2 graphs
behind Dev*. The desktop asks each server. One that does not answer shows its last known version, with the time. Versions
are matched by commit and hash, because each server counts its own releases. The table also lists [your
applications](platform-builds.md#which-version-is-where).

#### What the Production pair needs

- **Two server processes,** and one PostgreSQL with a copy that confirms each commit, and a tool that switches over.
  PostgreSQL [does not include one](https://www.postgresql.org/docs/current/warm-standby-failover.html). Patroni is one.
- **A third machine to vote,** like the witness of a Windows cluster. Two machines cannot tell a dead partner from a
  broken cable.
- **Shared file storage** that survives losing either host, such as a file cluster or S3-compatible storage.
- **An address.** Workers and desktops get both host names. Webhooks and browsers need one name, from a load balancer or
  an address that moves.

What happens to running work:

- **A server process stops.** Workers ask the other one and carry on.
- **The database switches.** Workers keep reading and calculating. One that is ready to commit [waits up to a
  minute](platform-workers.md#how-work-reaches-a-worker), then rolls back and runs that piece again later. Both copies
  had confirmed each permission to commit, so none is forgotten.
- **A whole host dies.** Other workers take over its pieces after five minutes. A piece that had permission to commit
  and never reported back is Unknown.
- **Only one copy is left.** Varia carries on and opens an alert. The outdated copy must never take over by itself,
  because it may have forgotten a permission. Patroni's [synchronous
  mode](https://patroni.readthedocs.io/en/latest/replication_modes.html) works this way.

Jobs are compared and copied between servers as [the jobs page](platform-events.md#changing-things-safely) describes.

### Different versions

The desktop works with somewhat older servers. It sends only the fields you changed, so it cannot erase a setting it
does not know. If the gap is too wide, tabs become read-only and Varia offers the update it needs.

## Signing in

The server accepts three kinds of sign-in, and you turn on what you need:

| Way in | For | Notes |
| --- | --- | --- |
| **Your identity provider**, through OpenID Connect | Companies on Entra ID, Okta, Keycloak and similar | Recommended for teams |
| **Windows domain sign-in** | Shops with Active Directory | No password to type, as in SQL Server. [Signing in again](#deploying-and-who-may) needs a passkey or an authenticator app. On Windows servers first |
| **Built-in accounts** | One person, a lab, and emergencies | Password with an authenticator app, or a passkey. One administrator account always exists, and creating the first needs a code shown on the server itself |

SAML is left out, because a provider such as Keycloak can translate it. So is typing a domain password into Rune,
because the server would then see it.

Whichever way you come in, the server issues its own short pass: ten minutes, renewed quietly for up to twelve hours,
and checked on every request. The desktop and command line sign in through your browser and keep the pass in the
operating system's own store. Each server accepts only its own passes, so a hacked development server cannot reuse yours
in Production.

**Pipelines store no password.** GitHub and GitLab prove which repository and branch a job came from. The proof names [the
one server it is for](https://docs.github.com/en/actions/reference/security/oidc), so a hacked test server cannot use it
in Production, and Rune recognises the repository by its permanent id. It accepts only runs started by a push,
by hand or by a schedule. Runs started by a [pull request or a
comment](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows), a [merge
request](https://docs.gitlab.com/ci/secrets/id_token_authentication/) or [another
pipeline](https://docs.gitlab.com/ci/pipelines/downstream_pipelines/) can carry the name of a trusted branch. A tag with
that name does not count. If you have listed that
repository and branch for that project in that environment, Rune gives it a ten-minute pass that can only have the project
built and submit a release or, if you allow it, [send built files](platform-builds.md#sending-one-in) or apply job files.
Azure DevOps signs in through Entra. Anything else gets a stored token with the same limits, which expires after 90 days
unless you choose another date. An alert opens a week before. Such an account can also be allowed to start, stop or retry
[named jobs](platform-operating.md#command-line).

The sign-in server inside Rune would be OpenIddict (Apache-2.0), so nothing commercial is needed.

## Permissions

A grant is one sentence: *Finance Operators are **Operators** of **Finance** in **Production***. It covers a server, a
project, an environment, or a project in one environment. People and groups are recognised by their provider and the
permanent id it gives them, never by name or [mail
address](https://learn.microsoft.com/en-us/entra/identity-platform/claims-validation). So a new group with an old name
gets nothing. Grants only add, and there is no deny, so the answer to "why can they?" is a short list: every
grant that allows it. To take a right away, remove all of them.

A **role** is a named list of rights. Six are predefined, and you can make your own:

| Predefined role | Can |
| --- | --- |
| **Viewer** | See status and history, without row values |
| **Operator** | Also run, stop, retry, enable, disable, edit jobs, events and calendars, settle unknown results, [mark a failed step as done or skip it](platform-operating.md#three-more-ways-to-recover), and go back to an earlier approved release |
| **Developer** | Also submit releases and [send built files](platform-builds.md#sending-one-in). Can run unsaved work and debug where the environment allows it. Production never runs unsaved work, and blocks debugging unless an administrator allows it. Debugging can show rows and passwords, so it also needs *See row data* |
| **Release approver** | Approve releases |
| **Environment manager** | Change settings, lists of targets and access, and save secrets. Removing the *Production* mark, its approval by a person, its second person or its block on debugging needs an administrator |
| **Server administrator** | Manage sign-in, workers and updates, read the audit record, approve extensions, and list the builders and builds that an environment trusts. This role alone does not approve releases or show rows |

**Your own roles.** Start from a predefined role or an empty one, and tick rights from one list, grouped as *See*,
*Run*, *Jobs*, *Releases*, *Debug*, *Environment* and *Server*. Running a job with other values, or a graph without a
job, is a right of its own, because a value can be another database. So *Night shift* can run, stop and retry a job as
it is, but not edit it or point it somewhere else.

- **The predefined six cannot be edited, only copied, and no other role can use their names.** *Operator* therefore
  means the same on every server.
- **A right brings what it needs,** and the form says so. Whoever can edit a job can start work, because a schedule
  starts it.
- **Only a server administrator makes or changes a role.** An environment manager gives roles to people, but only for
  the projects and environments they manage. A role with a right from *Server* can be given only for the whole server,
  and only by a server administrator.
- **Changing a role shows who gains and loses what** before you save. It is versioned and can be undone, like any other
  change to access.
- **New rights start switched off** in your own roles after an update, and the update lists them.
- **A role can be copied to another server,** and *Compare* shows where two servers differ.

*See row data* is a separate switch on any grant. Without it, you see an error's number or type, step, table and column,
but not its text. You also do not see what your own code wrote to the log, what an event brought, step results, variables,
or SQL and settings worked out from them. Any of these may hold a value: a database error often prints the row's key.
Alert notices leave such text out, because Rune cannot check who reads them. Only someone with *See row data* can switch
it on for a receiver, and a changed address turns it off again. A step that waits for approval names the role or people
who may answer it. A release cannot go live where that role is missing, and a role cannot be renamed or deleted while a
live release or a waiting step names it. Where a second person is required, whoever started the execution cannot answer.
Who may edit a graph is decided by Git, not by Rune.

**The first person can do everything.** Setup asks which account you will work with, and ticks all six roles, the two
rights below and *See row data* for it. Untick what somebody else will do.

**Two rights are never given to a group:** approving releases and saving secrets. A role can include them, but they work
only for people that an administrator has named one by one. Anyone else with the role gets the rest of it. Otherwise,
being added to a group in the company directory would be enough to approve a release.

**Managing it:**

- **Ask it a question.** *What can Kari do here, and why? Who can deploy to Production?* The answer comes from the same
  code that enforces the rules.
- **See a change before you save it:** which people gain or lose what. Whoever may change access or roles can also give
  themselves more. Rune allows it, because a small team may have only one such person, but tells everyone else who
  manages access there. Each save is a numbered version and can be undone, but undoing another change never gives access
  back to someone whose access was ended.
- **You cannot lock yourself out.** Rune refuses to remove the last administrator who can sign in, and new sign-in
  settings can be saved only after you have signed in with them.
- **When someone leaves,** *End access* works from their next request, on that server only. Varia lists the other
  servers you are signed in to where they still have access. Without it, Rune notices within 15 minutes for a Windows
  domain and an hour for other providers, but never for a built-in account.
- **If the provider is down,** jobs carry on, open sessions last out their time, and the built-in administrator can sign
  in. Setup suggests giving that account the Operator role too, so that it can stop and retry work.
- **Everything is recorded** with the grant that allowed it, and a copy leaves the server. This audit record is part of
  the core server, not an extension. [Its section](platform-operating.md#the-audit-record) says what
  it holds. Seeing access and this record is a right of its own, so an auditor needs no right to change anything.

## Deploying, and who may

1. A developer or a pipeline **submits** a release. Submitting changes nothing.
2. The deploy screen shows the differences, the jobs affected and the checks.
3. A **release approver** presses *Approve* and signs in again. The server then [signs](platform-secrets.md#the-methods)
   the release and records who approved it. It goes live now or at a booked time.

**Who must approve is set per environment.** Production asks for a person unless the administrators turn that off.
Development and Test accept a [builder's](#one-server-per-environment) signature alone from the start, so a merge can go
live by itself.

- **What you give up.** Whoever may submit a release there, or takes over the pipeline or the builder, can then put any
  code live, and that code can read every stored password its connections use. The screen says so before you switch.
- **Signing in again is a real sign-in.** Your provider asks for the password, passkey or second step. Varia checks in the
  signed answer when that happened (`auth_time`), and refuses without it. Entra sends it [only if you turn it
  on](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference). Each sign-in counts for one
  action, which the screen names. A Windows domain signs you in without asking, so that is not enough. People who come in
  that way add a passkey or an authenticator app in Varia once, with a one-time code from an administrator, and use it
  here. Nobody has a key to receive, store or lose.
- **What the approval stops:** a stolen session, mistakes, and a hacked pipeline that releases by itself. It does not
  show code that a hacked builder adds while compiling, because the approver reads the source. Nor does it stop someone
  who can sign in as an approver, so give approvers a second step. A second person helps too. It also does not stop
  whoever controls the server or the sign-in provider.
- **Settings still need a person.** A builder signs code, never connections or other settings. Those go live only
  as a release approver approved them. Otherwise a hacked pipeline could pair good code with a changed address and
  collect a password. A [list of targets](platform-targets.md) counts as soon as a person saves it, or a second person
  approves it, but a pipeline can never change one.
- **Turning it back on** lists the live releases that no person has approved. They keep running until you approve, replace
  or withdraw them.

**A second person** is off by default, with a switch per environment. Setup asks once, when a second person gets the right
to approve. When it is on, one person submits a release and another approves it, and each change to a job is approved by
someone else who may edit that job. If a pipeline submitted the release, two people must approve. While it is off, one
person can take a change into Production alone, and the history shows it.

**A stolen session** can start approved work, edit jobs and see what its owner sees. It cannot approve a release. It can
reach a password only where the environment lets its owner run unsaved work, or release without an approval, because that
code can read what it uses.

**A fresh sign-in is needed** for approving, answering a waiting step, debugging, exporting rows, sending error texts or
results outside, and rolling back, and for changing how anyone signs in, your own passkeys and authenticator apps
included. It is also needed for every change that could send a password or code somewhere new: access, who must approve,
builders, extensions, workers, installed runners, lists of targets, the keys of hosts, the *Production* mark, and the
switches for debugging and unsaved work. **Test connection** needs one too, if anything in the connection is not approved
yet, because it really sends the password or token there. An Operator can go back to an earlier release exactly as it was
approved, with the settings it had. Keeping newer settings makes a new release, which must be approved. Going back also
holds every booked or automatic release for that environment until someone lets it continue.
