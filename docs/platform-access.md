# Reaching a machine

Part of the [platform proposal](platform-proposal.md). Status: my proposal. Nothing is built.

## An SSH connection

An SSH connection belongs to the environment, and many [machines](platform-targets.md) can share it:

```kdl
connection ssh-deploy kind=ssh {
  address from=target.address
  user "varia"
  key secret="ssh-deploy-key"
  through jump-oslo
  administrator sudo secret="varia-sudo"
}
```

**Make key** creates an Ed25519 key. The private half is [encrypted for the server](platform-secrets.md) at once and
never shown. You copy the public half to the hosts:

```text
restrict,from="10.0.4.7" ssh-ed25519 AAAAC3Nza... varia-production
```

[`restrict`](https://man.openbsd.org/sshd#restrict) switches off forwarding and terminals, and `from` names the addresses
it may come from: your workers, or the jump host if you use one. A jump host also needs `port-forwarding`.

| Sign in with | Good to know |
| --- | --- |
| **A key on the server** | The default. The worker keeps it in memory only. You can also paste an RSA, ECDSA or Ed25519 key |
| **A key file on the worker** | For keys that another tool manages. The server keeps the passphrase |
| **Kerberos** | For hosts in a domain. No stored key |
| **A password** | A poorer choice: a false host learns it. A key gives a false host nothing to reuse |

### Is it the right host?

**A new host is never accepted silently.** Until its key is confirmed, no step runs there. A confirmed key counts at once.
A change of its address, account, way to sign in or pools waits for [an approval](platform-servers.md#changing-a-setting).

- **By hand:** the test shows the fingerprint, and you compare it on the host. **Test all** lists every new one.
- **From a file:** import a `known_hosts` file.
- **By a certificate authority** that signs your host keys. The certificate must name the host, so that one hacked host
  cannot pose as another. This suits machines that come and go.

**If a key changes,** and no certificate authority that you trust signed the new one, Varia sends nothing and shows both
fingerprints. Someone who may change connections accepts the new one. A [rebuilt
machine](platform-builds.md#a-page-for-each-machine) and an attacker look the same.

**Jump hosts.** `through` names another SSH connection. The worker checks both host keys. A jump host may [drop
connections](https://man.openbsd.org/sshd_config#MaxStartups) when many arrive at once, so Rune opens a few at a time.

### Test connection

It runs on a worker and names the stage that failed, for the jump host too. Like **Make key** and **Test all**, it is a
[Button](platform-extensions.md#forms-and-looks) in the connection's panel:

| Stage | Example |
| --- | --- |
| Reach the host | *No such name*, *refused*, *no answer*, *no encryption method in common* |
| Check the host key | *New* or *changed*, with the fingerprint |
| Sign in | *web-07 refused this key for varia* |
| Run a command | *This account has no shell* |
| Become administrator | *sudo wants a password, and none is set* |

## Which SSH library

| | OpenSSH's program | [SSH.NET](https://github.com/sshnet/SSH.NET) | [Tmds.Ssh](https://tmds.github.io/Tmds.Ssh/) |
| --- | --- | --- | --- |
| **Post-quantum key exchange** | [From 9.0](https://www.openssh.com/pq.html), but not in the 9.5 on the Windows 11 I tested | Yes | Yes |
| **Many commands on one connection** | [Not on Windows](https://github.com/PowerShell/Win32-OpenSSH/wiki/Project-Scope) | Yes | Yes |
| **Jump hosts** | Yes | Only through a port opened on the worker | Yes |
| **Private key** | A file or an agent | In memory | In memory |

**I pick Tmds.Ssh** (MIT), which also has Kerberos. **The catch:** it is at version 0.90 and nearly all by one person. So
it sits behind our own interface. If the project stops, we change to SSH.NET, which is older and widely used. Rune prefers
post-quantum methods and shows what each host agreed to.

## Windows hosts

Host steps take three kinds of connection: `ssh`, `remoting`, and `runner` for a host that [calls
out](platform-automation.md#how-it-works). A project asks for `kind=host`, which accepts all three, so one list can mix
them.

```kdl
connection win-deploy kind=remoting {
  address from=target.address
}
```

- **In a domain:** PowerShell remoting from a Windows worker, with Kerberos, as the worker's own account. If that is a
  [group managed
  account](https://learn.microsoft.com/en-us/windows-server/identity/ad-ds/manage/group-managed-service-accounts/group-managed-service-accounts/group-managed-service-accounts-overview),
  nobody handles a password.
- **Otherwise:** OpenSSH for Windows with a key. For administrators, the key goes in [a file of its
  own](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_keymanagement).
- **The second hop.** A [remoting
  session](https://learn.microsoft.com/en-us/powershell/scripting/security/remoting/ps-remoting-second-hop) or [SSH key
  session](https://docs.ansible.com/ansible/latest/os_guide/windows_ssh.html) cannot use your account on a third machine,
  such as a file share. Let the worker fetch the file and send it. For remoting, a domain administrator can
  allow *resource-based delegation* instead.
- **Local accounts** in Administrators [lose those rights
  remotely](https://learn.microsoft.com/en-us/troubleshoot/windows-server/windows-security/user-account-control-and-remote-restriction),
  unless a registry setting lifts that for the whole machine. Varia names the setting but never changes it.

## Running as administrator

`elevate #true` on a step means root or administrator. `run-as "postgres"` means another account. Both are off at
first, and the deploy screen lists every step that uses them, or could if a variable decides.

**On Linux, through sudo:**

- **With a password,** Rune waits until sudo asks, then answers on standard input. If it sent the password first and
  sudo did not ask, the shell would run the password as a command. Whoever controls a host can read this password there. If
  hosts share one, let the account sign in with a key only, or give each host its own as a [secret value of the
  target](platform-targets.md).
- **Without one (`NOPASSWD`)** is simpler, but then whoever has the key is root.
- **`requiretty`** refuses Rune. It is [off by default](https://www.sudo.ws/docs/man/sudoers.man/#requiretty), and the
  test shows the line that turns it off for this account.
- **A sudo rule for a few commands** works only for a **Command** step with exactly that command. Other steps run a shell
  as root, so their rule must allow everything, [as in
  Ansible](https://docs.ansible.com/ansible/latest/playbook_guide/playbooks_privilege_escalation.html#privilege-escalation-must-be-general).
- **`run-as` leaves no temporary file that others can read,** a [known trap in
  Ansible](https://docs.ansible.com/ansible/latest/playbook_guide/playbooks_privilege_escalation.html#risks-of-becoming-an-unprivileged-user).
  Content goes through standard input, and the other account writes the file itself.

**On Windows,** an administrator's session already has full rights. `elevate` only tells the approver, and holds nothing
back. For another account, use a second connection, or a [temporary
service](platform-automation.md#safety-when-things-break) with a group managed account.

Left out for now: `su`, `doas` and signing in with SSH certificates.

## Facts about a host

```kdl
for-each-target host in=web id=t7f3a {
  step facts tool=host.facts id=s5d2n {
    connection from=host.shell
  }
  if #"facts.Os.Id == "ubuntu" && facts.Os.Version >= "24.04""# id=c8w4r {
    after facts on=success
    // steps for newer Ubuntu
  } // if
} // host
```

| Fact | Gives |
| --- | --- |
| `Os` | `IsWindows`, `IsLinux`, `IsLike("debian")`, `Name`, `Id`, `Version`, `Kernel`. Versions compare by number: 24.10 is after 24.4 |
| `Name`, `Addresses` | Text, list of text |
| `Cpu`, `Cores`, `Memory`, `Disks` | `x64` or `arm64`, number, bytes, list with size and free |
| `Kind` | Physical, virtual machine or container |
| `Init`, `Packages`, `StartedAt` | Such as `systemd`, `apt-get`, and a time |
| `RebootPending` | Yes, no or not known |

- **Typed.** The editor completes names. Arch Linux, for example, has no version. Asking for it there fails the host, so
  check `HasVersion` first.
- **Read where you place the step,** in one command without elevation. If that fails, the host fails. No condition
  quietly becomes *false*.
- **They are an ordinary result.** A retry keeps them. After a **Reboot** step, place another **Read facts**.
- **Facts from earlier executions never decide.** The [machine's page](platform-builds.md#a-page-for-each-machine) shows
  them with their age.
- **Facts of all hosts:** a loop that only reads facts [returns them as a
  list](platform-containers.md#variables-and-results).

**Your own fact is a step.** A **Command** step reads its output into your type, or a Function asks the `Host`. Mark the
command *only reads*, so that a [preview](platform-automation.md#preview-then-apply) runs it too. Later
conditions use the result, such as `pg.Major >= 17`.

## What was tested

- **Tmds.Ssh, from C#,** against a small test server on the same PC: a changed host key and an unknown client key were
  refused, a jump host worked, and ten commands shared one connection. GitHub's server agreed to both post-quantum
  methods.
- **Facts** came from Windows 11, and from Ubuntu in WSL over SSH in about 0.13 seconds. Ten sample `/etc/os-release`
  texts were read correctly.
- **sudo** was only imitated, by two scripts. One showed the password being run as a command.

**Not tested:** signing in to a real OpenSSH server, real sudo, certificates, Kerberos, PowerShell remoting, `run-as`, a
Windows host over SSH, and many hosts.
