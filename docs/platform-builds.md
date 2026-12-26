# Built files and machine history

Part of the [platform proposal](platform-proposal.md). Status: my proposal for stage 4, nothing is built.

An **artifact** is what a build made: a file or a folder, with a name, a version and a hash. Name and version may hold
only letters, digits, `.`, `-`, `_` and `+`, and must begin with a letter or digit. `shop 2.14.0` always means the same
content, even after its files are deleted.

## Sending one in

Build pools of Varia's own, which sign what they make, come in [stage 6](platform-proposal.md#build-order). Until then your
build system uses the command line:

```text
rune ops push publish/ --name shop --version 2.14.0 --on rune-test/Test
```

- **Who may.** The build [signs in like any pipeline](platform-servers.md#signing-in): GitHub, GitLab and Azure DevOps
  without a password, Jenkins with a stored token. An administrator lists which build may send which names. A person
  needs the right *Send built files*.
- **The server signs instead of a build worker,** and records sender, commit and build number. GitHub's
  [token](https://docs.github.com/en/actions/concepts/security/openid-connect) proves which commit the build ran on, not
  that this file came from it. With a stored token, the commit is only *stated by the sender*.
- **Only missing parts travel,** as with a [release](platform-servers.md#what-a-release-is). Large files go in parts of
  8 MB, so a broken upload continues. The artifact appears once every hash is right.
- **Send a folder, not a zip.** With 1 of 186 files changed, a folder sent 0.4 MB and a zip 10 to 34 MB, depending on
  where the file sat in it. A folder sent from Windows carries no Linux rights, so you name the files that may run.
- **Suggested limits:** 4 GB each, 100 GB together, checked before anything is sent.

**Container images** stay in their registry. Varia keeps the digest, so a moved tag changes nothing. Pages show the first
letters of the digest, and the tag it had when it arrived.

## From Test to Production

The same bytes move on, never a new build. Dev and Test accept what listed builds send. In Production a person approves
each version by [signing in, as for a release](platform-servers.md#deploying-and-who-may), because it is code too. That
has a switch of its own. For another Varia Server, the desktop copies the missing parts and the signed record, or you
carry a file.

## Installing a version

```kdl
graph roll-out-shop id=r4k8tz {
  parameter version type=artifact name="shop"
  for-each-target host in=web id=t2m7c {
    install shop id=i9d3w {
      artifact from=version
      step put-in-place call="./switch-shop.blueprint" ref=b3h8wq id=s3c8v {
        set shell from=host.shell
        set app from=version
      }
    } // shop
  } // host
}
```

**Install version** is a container around [the steps you draw](platform-host-steps.md#a-folder-for-each-version). It
records what each machine got. The job or the start form picks the version:

| Choice | Means |
| --- | --- |
| **Picked** | One you name |
| **Newest** | The last one accepted here, which may not have the highest number |

To roll out by itself, for example in Test, attach the event *new version of shop* to the job. It happens when a version is
accepted there, and fills in `version`.

The version is chosen once, for all machines and every retry. The preview shows *2.13.1 → 2.14.0* per machine.

## What is deleted

Every night Varia deletes the files of each version, unless:

- a job names it, or an execution that waits, runs or can still be retried uses it
- a machine has it, or may have it
- it is one of the last 3 versions that any one machine had
- it arrived in the last 30 days, waits for approval, or is the newest one accepted here
- someone pressed **Keep**

You can change both numbers and the [size limit](platform-events.md#cleanup-and-size-limits). A page lists what goes
tonight, and why the rest stays. Near the size limit an alert opens. At the limit new files are refused, and nothing in
use is deleted. [Stages](platform-proposal.md#growing) have their own limit, so loads carry on.

**Tested in a model:** in 200,000 random runs with 4.4 million starts, most of them during a cleanup, nothing in use was
lost. Both the start and the cleanup must lock the version first, and only then look whether it is in use.

## Which version is where

The [table of projects and environments](platform-servers.md#one-server-per-environment) also lists your applications,
each with the [group of machines](platform-targets.md) it goes to, such as *2.14.0 on 7 of 8*. Click one for its machines:

| Shown | When |
| --- | --- |
| **2.14.0** | Every step in the container succeeded, with its checks |
| **Partly 2.14.0, was 2.13.1** | A step failed |
| **Unknown: 2.13.1 or 2.14.0** | Contact was lost, and [looking](platform-automation.md#safety-when-things-break) did not settle it |
| **2.14.0, 1 file differs** | A later check found a change made by hand |

Varia notices manual changes only when a job [runs the checks](platform-automation.md#preview-then-apply), and shows
when that was. A folder is compared file by file, except files that its Unpack step lists as changed later. A package is
compared by version, an image by digest.

**To go back,** install an earlier version. An Operator can do that alone if it was approved here before.

## A page for each machine

```text
 web-03   Production   also 10.0.4.13      last reached 21 Dec 02:14
 Ubuntu 26.04, 4 cores, 16 GB              read 21 Dec 02:14
  Installed  shop, unknown: 2.13.1 or 2.14.0
 Owed       restart nginx, since 19 Dec
 Unknown    1234, step migrate             [ Settle ]
 1234  21 Dec  unknown here   changed /srv/shop
 1229  20 Dec  check only     1 difference
```

It comes from what executions saved, without an agent or polling, so facts are as old as the page says.

- **Who sees it:** Viewers see what changed. File contents need *See row data*. Executions of projects you may not see
  are only counted.
- **How long:** history as long as [execution records](platform-events.md#where-things-are-kept). The rest stays until
  settled, or until you press **Retire machine**, which also frees its versions.
- **Who may tidy up:** an Operator marks an owed restart as done, and an Environment manager retires a machine. Both give
  a reason.

**Is it the same machine?** A page belongs to a name in the environment's [list of machines](platform-targets.md), or to a
connection that is used without that list. If a known name answers with a new host key, no step runs there until someone
[accepts the key](platform-access.md#is-it-the-right-host). **Rebuilt, or another machine?** The same screen asks this.
*Rebuilt* clears what is installed and owed, and keeps the history. A retry of an older execution then does this machine
from the top. To set it up again, run your graphs with [only this machine picked](platform-targets.md#run-only-on-some).
*Another machine* starts a new page.

**Without a host key, or with a signed one.** For PowerShell remoting, which
has no such key, Varia uses a hash of the system's own id. If a [certificate
authority](platform-access.md#is-it-the-right-host) signed the new key, nobody is asked: a new key together with a new
system id counts as *Rebuilt*.

**Not noticed:** one machine under two names or in two environments. It has two pages, and a restart owed on one page is
not done by the other. Keep each machine in one environment if you can.

## Compared with others

- **Octopus** [keeps every release shown on its
  dashboard](https://octopus.com/docs/administration/retention-policies), but has [deleted a deployed release's
  package](https://github.com/OctopusDeploy/Issues/issues/9212) whose name came from a variable. Varia uses the hash.
- **Azure DevOps** shows history per machine, but needs [an agent on
  each](https://learn.microsoft.com/en-us/azure/devops/pipelines/process/environments-virtual-machines).
- **AWX** shows [the job's outcome, not the machine's](https://github.com/ansible/awx/issues/15007). Deleting a job
  [deletes its results per machine](https://github.com/ansible/awx/blob/devel/awx/main/models/jobs.py).

**Left out:** cloud machines that are rebuilt all the time. **Not tested:** real hosts, uploads and PostgreSQL.
