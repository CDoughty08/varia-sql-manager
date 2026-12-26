# Host steps

Part of the [platform proposal](platform-proposal.md). Status: my proposal, nothing is built. How a step checks, applies
and survives a crash is in [Machines and deployments](platform-automation.md#preview-then-apply).

## The first version

In a [count of 317,757 tasks](https://mike42.me/blog/2019-01-the-top-100-ansible-modules) from public Ansible roles,
files, templates, commands, services and packages lead.

| Step | You fill in | Done when | Watch out for |
| --- | --- | --- | --- |
| **File** | Path, owner, rights, and a project file, an artifact, or a web address with its hash. [Templates and single settings](platform-config.md) have their own steps | Content and rights match | If the path is a link, the file behind it changes, unless you choose *replace the link*. With elevation, a link that an ordinary account could have made is an error |
| **Folder** | Path, owner, rights | It exists | Deleting a full one needs *with everything in it*. It never follows links, and stops at a disk or share that is mounted inside |
| **Link** (Linux) | Path, and where it points | It points there | |
| **Unpack** | A zip, a tar or an artifact that is a folder, and where to put it | Every file matches by hash | It reads every file |
| **Package** | Name or installer file, version. Or *all installed packages* (apt and dnf), `all-installed #true` | The system lists that version, or offers nothing newer | [Below](#packages) |
| **Service** | Name, running or stopped, start at boot. On Windows also program and account | It stayed up for 10 seconds, or as you set | [Below](#services) |
| **User**, **Group** | Name, groups, password | Account and groups match | [Passwords](#passwords) |
| **Registry value** | Key, name, type, value | Type and value match | 64-bit view unless you choose 32-bit. They can [differ](https://learn.microsoft.com/en-us/windows/win32/winprog64/registry-redirector) |
| **Windows feature** | Names | Windows lists it as installed | Windows Server only. May need a reboot |
| **IIS site** | Name, folder, addresses, application pool | Site and pool are started | For https, the certificate must be on the host |
| **Command** | Program, arguments, your own check | Your check says so, see below | Without a check: *at least once* or *at most once* |
| **Wait until ready** | A port, or a web address and its answer | It answered | |
| **Reboot** | Always, or only if one is owed (`when owed`) | The host [has started again](platform-automation.md#safety-when-things-break) | If the host cannot say whether one is owed, the step fails and says so. Choose *always* there |

- **The check of a Command** is a second command, in a `check` block. `only-reads #true` marks a command that changes
  nothing. If it ends with 0, the step is done. With 1, or another number that you list, the command runs. Anything else
  fails the step, because the check itself may be broken.
- **Wait until ready** is one more kind of the [Wait step](platform-events.md#wait-partway-through-a-graph), with the same
  limit. With a `connection`, the host itself asks, using its own `curl` or PowerShell, so `localhost` means that host.
  Without one, the worker asks.
- **On Linux, a service's unit is a File step.** The Service step makes systemd reread it.
- **On other pages:** [Read facts](platform-access.md#facts-about-a-host) and [Run as a temporary
  service](platform-automation.md#safety-when-things-break).
- **To hand over a data file,** use the ordinary [file steps](platform-files.md#file-steps) over SFTP. The File step here is
  for a file whose content, owner and rights must stay as you set them.
- **[Elevation](platform-access.md):** File, Folder, Link, Unpack, Registry value and Command need it only for some
  places. Other steps that change something normally need it. A check that may not read says *cannot read*.
- **The panels** use [Choices](platform-extensions.md#forms-and-looks) to list services or features from a host you
  pick, Check, and Show for the exact commands. A Button fills them in from a host.

## Blank, changed and removed

- **A blank setting is left alone** on the host. Clearing one does not undo it. Write the old value.
- **Removing is something you write:** `state absent`. Deleting a step from the graph removes nothing from a host.
- **Lists,** such as a user's groups, mean *at least these*. *Exactly these* removes the others.

## Packages

First come apt, dnf and Windows installers, MSI or not.

- **All installed packages** is for patching. The host's own list of offers can be weeks old, so the check, also in a
  preview, refreshes it first, as `apt-get update` does. That installs nothing. If any package source cannot be read, the
  step fails. Plain `apt-get update` only warns then and ends with 0 (tested on Ubuntu 26.04), so the step adds `-o
  APT::Update::Error-Mode=any` and also looks for that warning. The preview lists each package with its old and new
  version. If the host's package source offers something else by the time you apply, that host stops. Draw a Reboot step,
  *only if one is owed*, after it.
- **Any version** leaves an installed package alone. Plain `apt-get install` would upgrade it. *At least* and
  *exactly* compare by the package system's own rules.
- **Someone else is installing:** apt is locked, or Windows Installer returns
  [1618](https://learn.microsoft.com/en-us/windows/win32/msi/error-codes). For apt and an MSI nothing has started, so the
  step waits and tries again, up to a limit. An installer that is not an MSI may already have done part of its work, so
  there the step fails. It never deletes a lock file.
- **A held package or an older version** stops the step, unless you allow it there.
- **A configuration file that you changed** stays as it is when Debian or Ubuntu packages are upgraded, and the package's
  own new one is saved beside it. Without this choice, `dpkg` stops to ask, and nobody is there to answer.
- **Code 3010** is success with a reboot owed. The step returns `RebootPending`, for an If or a Reboot step. Rune also
  notes it for the host until the host has started again, so a later execution still knows. Varia does not reboot by
  itself, but some installers do.
- **Windows programs** are found by product code or uninstall key, among 64-bit, 32-bit and per-user ones. Some list no
  version, so you can name a file whose version counts instead.

## Services

- **Running is not enough,** because a program can die a second later. The same process must still be there after the 10
  seconds. **Wait until ready** shows that it answers. A systemd unit that is meant to end, `Type=oneshot`, has no lasting
  process, so there only its result counts.
- **Stuck in stopping.** Windows [sends such a service no more
  requests](https://learn.microsoft.com/en-us/windows/win32/services/service-status-transitions). The step fails at its
  limit, unless you chose *end its process*. It refuses that if other services share the process.
- **A new program or account counts only after a restart,** because a running Windows service keeps the old one. Change it
  in one Service step, and name that step in `restart-if-changed` on a second one.
- **A deleted Windows service** can [stay until every program lets go of
  it](https://learn.microsoft.com/en-us/windows/win32/api/winsvc/nf-winsvc-deleteservice), or until a reboot. The
  step waits for that.

## Files and archives

- **A file in use** cannot be replaced on Windows. The old one stays and the step fails. Stop the service first or use
  [a folder for each version](#a-folder-for-each-version).
- **An archive is checked before anything is written.** The step refuses paths and links that lead outside, two entries
  with one name (on Windows also if only case differs), devices, and more data than your limit.
- **It unpacks beside the target, then renames.** If the folder exists with other content, the step stops. List files that
  a later step changes, such as `changed-later "appsettings.json"`. They are unpacked once and not compared afterwards.

## Passwords

**Best is none:** a [group managed service
account](https://learn.microsoft.com/en-us/windows-server/identity/ad-ds/manage/group-managed-service-accounts/group-managed-service-accounts/group-managed-service-accounts-overview)
or an [application pool
identity](https://learn.microsoft.com/en-us/iis/manage/configuring-security/application-pool-identities). Otherwise you
pick a [secret](platform-secrets.md) by name.

- **How it travels.** On Linux, through the standard input of
  [`chpasswd`](https://man7.org/linux/man-pages/man8/chpasswd.8.html). A password with a line break is refused, because
  each line there sets another account. On Windows, as a protected parameter in PowerShell remoting, or standard input
  over SSH. Never with `sc.exe`, which takes it [on the command
  line](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/sc-config).
- **A check cannot see whether a password is right.** So Rune notes which saved version it last set, per host and account,
  and sets it again when you save a new one, when the step had to create the account, or when the [machine was
  rebuilt](platform-builds.md#a-page-for-each-machine). If someone changed it by hand, save the password again on the
  server. That counts as a new version.
- **A Windows service keeps its own copy.** After a change it [runs on, then cannot
  restart](https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/change-method-in-class-win32-service). Change
  both in one graph, and draw the restart that proves it.
- **The right to log on as a service** is a tick box on the Service step.

## A folder for each version

Each version gets its own folder, and one small change makes it live. Called for each host:

```kdl
blueprint switch-shop id=b3h8wq {
  input shell type=connection kind=host
  input app type=artifact
  var folder type=string value=#"$"/srv/shop/versions/{app.Version}""#

  step unpack tool=host.unpack id=s1u4c {
    connection from=shell
    source from=app
    folder from=folder
  }
  step switch tool=host.link id=s7k2n {
    after unpack on=success
    connection from=shell
    path "/srv/shop/current"
    to from=folder
  }
  step restart tool=host.service id=s4r9p {
    after switch on=success
    connection from=shell
    elevate #true
    name "shop"
    state running
    restart-if-changed switch
  }
}
```

- **Going back** means the earlier artifact. If its folder is still there, only the link changes and the service
  restarts.
- **On Windows,** change the service's program or the IIS site's folder instead, as [Octopus
  does](https://octopus.com/docs/deployments/windows/iis-websites-and-application-pools). Windows [cannot replace a
  folder in one move](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexa).
- **Old folders stay** until you draw a step that deletes them.

## Later, or left out

- **Later:** Windows updates, firewall rule, certificate, environment variable, and `winget`. On servers that
  [needs Windows Server 2025 and a first sign-in](https://learn.microsoft.com/en-us/windows/package-manager/winget/).
- **As extensions:** Docker and Compose, Chocolatey, other package systems.
- **Left out:** scheduled tasks and cron, because a [job](platform-events.md) does that, and Git checkout, because you
  deploy an [artifact](platform-builds.md).

## What was tested

A C# prototype ran File, Folder and Unpack on Windows 11 and Ubuntu, and refused the bad archives I made. Ubuntu accepts
two of those on purpose: a colon in a name, and names that differ only in case. It read real lists of services and
packages and agreed with `dpkg` on 3,000 version comparisons.

- `systemctl show` reports success for a unit that does not exist, so the step reads `LoadState` first.
- `ln -sfn` left moments without a link. Making a new link and renaming it over the old one left none.
- One PC had files waiting for a reboot, while two other signs said no. So that list alone is no reason to reboot.

Not tested: installing, changing services, users or the registry, dnf, IIS, passwords, or a host over the network.
