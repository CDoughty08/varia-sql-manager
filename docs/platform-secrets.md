# Secrets

Part of the [platform proposal](platform-proposal.md). Status: settled is one simple design: post-quantum encryption with
NIST-approved methods, and one key that Varia makes or that you provide. FIPS 140 is not a goal for now. The details are
my proposal. Another design, with [keepers](platform-keepers.md), is parked and could become an extension that you choose
to install.

**Best is no password at all.** With Windows service accounts, Kerberos and [managed
identities](#cloud-sign-in-without-a-password), Varia has no password to store. The rest of this page is for passwords
that must be stored.

## One key

Each Varia Server has one **server key** of 256 random bits. Setup offers two ways:

- **Varia makes it.** You save a copy, and setup continues only when you have entered part of that copy again.
- **You provide it,** as a file or an environment variable, for example filled by your own vault. Varia reads it at each
  start and never writes it anywhere. It must be a random key, not a passphrase, because a passphrase can be guessed.

A key that Varia made is a file that only the server's account can read. The key is never in the database, a backup, a log
or Git. A worker on the same machine always runs under another account, and so does the small program for [webhook checks
and alert channels](platform-extensions.md#where-it-runs). Otherwise any Script or extension could read the key. A key
given in an environment variable is never passed on to a program that the server starts. Both servers of a pair use the
same key. At each start, the server checks that it has the right one.

## Saving and using a password

1. **You type it** in the desktop app or the command line. It is encrypted for the server before it leaves your computer,
   with a public key that the server signs with its own *signing key*. Your computer remembers that signing key from the
   first sign-in, when it shows a fingerprint to compare with the one on the server's host.
2. **The server stores it encrypted,** each password with a random key of its own, which the server key encrypts. The
   name, environment and address are locked to it. Someone who can edit the database cannot attach it to another address.
   Each secret also names the projects that may use it, and only someone who may save that secret can add one.
3. **A worker gets it** only for work that it holds: an execution, a look for an event, a button or list that someone
   used, such as **Test connection**, or **Refresh** on a [list that fills
   itself](platform-targets.md#lists-that-fill-themselves), or the two checks before a retry, which only read: [was the
   target restored](platform-executions.md#was-the-target-restored), and [a look at a known
   error](platform-executions.md#a-look-at-a-known-error). It gets passwords only for connections that name its own
   [pool](platform-workers.md#pools), and other secrets only for the pieces that use them. An execution uses the
   connections that its release names, as they are [approved](platform-servers.md#changing-a-setting) in the environment,
   or those of its [list of targets](platform-targets.md). An event uses its connection in the same way.

   The password is encrypted for that worker's process, and kept in memory only. The keys of the Stages it reads or writes
   come the same way. A worker never gets the server key.

No screen in Varia shows a saved password again. Code that uses one can still read it, and so can someone who debugs that
code. To change the address of a connection, you type its password again. The old address and its password stay in use
until that change is approved, and are deleted once no running execution needs them. Every save is in the [audit
record](platform-operating.md#the-audit-record), by name. The history shows which executions used it.

**Changing the server key** is one command on the server's host, `rune server key change`. Varia makes the new key and has
you save a copy, or you provide it. The command encrypts the small keys again, not the data. The server's signing key is
stored the same way and stays, so desktops and workers still recognize the server. If someone may have copied the old
server key, let the command make a new signing key too. It then signs the kept releases, approved connections and built
files again. You add the workers and installed runners again, confirm the new fingerprint on each desktop, and give the
new public key to any server that trusts *Passed in Test* from this one. The old key still opens old copies of the
database, so also change all stored passwords and webhook secrets, and set up authenticator apps again. In a pair, stop
the other server first, and give it the new key before it starts. Older backups still need the older key, so keep that for
as long as you keep them.

**If the key is lost,** the stored passwords must be typed again, and backups, Stages and captured rows cannot be opened.
The server's signing key is lost with it. Varia makes a new one, and the steps above for a new signing key apply here too.
Authenticator apps must be set up again too. The first administrator does that with a code shown on the server's host.
That is why setup insists on a copy. If you provide the key, keeping a copy is up to you.

## The methods

| For | Method | Standard |
| --- | --- | --- |
| Everything stored | AES-256-GCM | [FIPS 197](https://csrc.nist.gov/pubs/fips/197/final) and [SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final) |
| Sending a password to the server or a worker | ML-KEM-1024, then AES-256-GCM | [FIPS 203](https://csrc.nist.gov/pubs/fips/203/final) |
| Signing | ML-DSA-87 | [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) |
| Fingerprints | SHA-384 | FIPS 180-4 |
| Making one key from another | HMAC with SHA-384 in counter mode | [SP 800-108](https://csrc.nist.gov/pubs/sp/800/108/r1/upd1/final) |

- **AES-256 counts as post-quantum.** NIST [expects it to stay
  safe](https://csrc.nist.gov/projects/post-quantum-cryptography/faqs). The methods that a quantum computer breaks are the
  older ones for exchanging keys and signing.
- **No older method runs beside ML-KEM.** That is simpler, but if someone finds a weakness in ML-KEM, only the TLS
  connection around it still protects a password on its way. NIST [remains
  confident](https://www.nist.gov/pqc/nist-statement-implications-recent-research-cryptographic-security) in it. ML-KEM
  protects passwords only on their way, so a stolen database or backup does not depend on it.
- **Each stored secret names its method,** so that it can be changed later.
- **Each signature covers what it is for:** a list of parts with its project, number and commit, a release with its number
  and environment, a connection with its environment and address, a built file with its name and version, *Passed in Test*
  for one list, the server's certificate, a request from a worker or runner, or an encryption key with the server or
  worker process it belongs to. A signature made for one of these is refused for any other.
- **Varia writes no encryption of its own.** It uses .NET's classes, or OpenSSL where those do not work.

### Windows, Linux and Mac

.NET hands ML-KEM and ML-DSA to the operating system. That works on Windows 11 24H2, Windows Server 2025, and Linux with
OpenSSL 3.5. On a Mac, .NET 11 [cannot reach
them](https://learn.microsoft.com/en-us/dotnet/standard/security/cross-platform-cryptography). Microsoft [plans that for
.NET 12](https://github.com/dotnet/runtime/issues/139437).

**So Varia ships its own copy of OpenSSL 3.5 for the Mac,** and calls it directly for these two methods only. The same
copy is used on Windows Server 2022, on Windows 11 before 24H2, and on Linux with an older OpenSSL. When .NET can do it
itself, the copy goes.

- **Tested on Windows:** OpenSSL and .NET's own classes read each other's keys, passwords and signatures in all 1,201
  checks. Sending one password took 0.03 ms.
- **Not tested yet: a real Mac.** That belongs in stage 0.
- **The price:** when OpenSSL fixes a security problem, Varia must bring out an update.

## What this protects against

| If someone has | Then |
| --- | --- |
| The database or a backup, without the key | They can read no password. The database still shows history, logs and settings |
| The right to change the database | They cannot read a password there, but they can give themselves rights and release code that uses one |
| The server key and the database | They can read every stored password |
| Control of the running server | The same, because the server has to open passwords for its workers |
| Control of a worker | They can read the rows of every piece it runs, and in time every password that its pool may use, but none of another pool. They can report false results, which steps in other pools then use. They can also use the worker's own account |
| Left the company | They can no longer sign in to Varia, but they still know every password they typed, or saw while debugging. Change those. If they had access to the server's host, change the server key, the signing key and [everything that the old key opens](#one-key). Also replace the server's password for PostgreSQL, its certificate, and the key of a builder on that host. If they had access to a worker's host, do what you do when [a worker may be hacked](platform-workers.md#adding-and-removing), and then add that worker again |

This is the honest limit of a simple design. SSISDB has the same one: its server can open what it stores. Two things
reduce it: connections without a password, and a vault that the worker asks by itself.

## Every store and link

| What | Protected by |
| --- | --- |
| Connection passwords, the server's own, such as for alert mail, and the server's signing key | The server key |
| Webhook secrets, callback keys, and the seeds of authenticator apps | The server key |
| The server's password for PostgreSQL, the private key of its certificate, and a [builder's](platform-servers.md#one-server-per-environment) signing key | Files on the host that only the server's or the builder's own account can read. Never in the database or a backup |
| The signing key of a worker or an installed runner | A file on its own machine that only its own account can read |
| Passes and tokens | Only a hash is stored |
| Passwords of built-in accounts | Only a slow hash is stored (PBKDF2) |
| Stages, captured rows, event bodies, large results and backup files | The server key. On a laptop, a key in the operating system's key store |
| Rows that a worker spills to its own disk | A random key that only that process has, in memory |
| History, logs, settings, jobs and releases, and each worker's [list of what it ran](platform-workers.md#one-rule-from-the-first-day) | Not encrypted by Varia. Use BitLocker, LUKS or your storage |
| Passwords on a laptop | The operating system's own key store |
| Between desktop, server and workers | TLS 1.3, with ML-KEM where the system offers it. The server needs a certificate that your computers trust, because you sign in through a browser. Passwords are encrypted with ML-KEM in any case |
| Between the server and PostgreSQL or S3-compatible storage on another machine, and between two copies of PostgreSQL | TLS, with the certificate checked. Without it the server does not start |
| Between the server and a file share | Whatever the share offers. Rows, results and backups in it are already encrypted, as above |
| Releases and approved connections | [Signed](platform-servers.md#deploying-and-who-may) |
| A worker to your databases, web services and hosts | Whatever the other side offers. Certificates are checked. A connection that skips the check, or sends a password unencrypted, is marked so, and the approver sees it |

**The server's certificate.** Setup takes one that you have, such as from your company, or makes one that is good only for
this server's name. The server also signs it with its own signing key, whose fingerprint you compare at the first sign-in
and workers get in their command. So desktops, workers and installed runners accept a new certificate from the same server
by themselves, and refuse any other. Your browser must trust it too. For one that Varia made, the desktop offers to add it
to those that this computer trusts, but never one that is for another name or can sign other certificates. An alert opens a
month before the certificate ends.

Windows supports ML-KEM in TLS but [leaves it
off](https://learn.microsoft.com/en-us/windows/win32/secauthn/tls-supported-groups-in-windows-11-24h2-and-later). The
setting is for the whole machine, so setup shows the command and you decide. Sign-in through Entra or another provider,
Kerberos and web certificates use the methods their owners choose.

**The oldest Windows** for the server, workers, installed runners and desktops that sign in is Windows 11 or Server 2022,
because of TLS 1.3. On an older SSIS server, start packages [through an Agent job](platform-files.md#run-an-ssis-package).
Windows has TLS 1.3 [from Windows 11 and Server
2022](https://learn.microsoft.com/en-us/windows/win32/secauthn/protocols-in-tls-ssl--schannel-ssp-). On a Mac, .NET uses
it [only with a
switch](https://learn.microsoft.com/en-us/dotnet/core/whats-new/dotnet-10/libraries#tls-13-for-macos-client), which Varia
turns on.

## Cloud sign-in without a password

**Sign in as** on a connection says who the worker is. These choices store no password in Varia:

| Sign in as | Works on | You fill in |
| --- | --- | --- |
| **This machine's Azure identity** | Workers on Azure machines and containers, and your own servers joined to [Azure Arc](https://learn.microsoft.com/en-us/azure/azure-arc/servers/managed-identity-authentication) | Nothing, or a client id if the machine has several |
| **Token file** (workload identity) | Workers in Kubernetes, or where another provider writes a token file | Nothing, if Kubernetes sets it up |
| **App with a certificate** | Any worker that reaches Entra | Tenant, client id, certificate on the worker |
| **Google, through Azure** | BigQuery from an Azure worker | Google's [configuration file](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-other-clouds), which holds no secret |

```text
 warehouse, in Production                          Pool: azure
 Server       acme.database.windows.net            Database  dw
 Sign in as   This machine's Azure identity        [ Test connection ]
```

- **For several workers, use one user-assigned identity.** They [can share
  it](https://learn.microsoft.com/en-us/entra/identity/managed-identities-azure-resources/overview), so you grant rights
  once.
- **Every program on an Azure machine can use its identity.** The address that hands out tokens is [open to all of
  them](https://learn.microsoft.com/en-us/azure/virtual-machines/instance-metadata-service). So Test and Production
  workers need separate machines.
- **On an Arc server,** sharing one identity is [still a
  preview](https://learn.microsoft.com/en-us/azure/azure-arc/servers/connect-user-assigned-managed-identity-preview), and
  the worker's account must be in the group *Hybrid Agent Extension Applications* on Windows, or `himds` on Linux.
- **On your laptop,** you sign in to Entra as yourself. Your rights may differ from the worker's.

**Long loads.** A token is checked [when a connection
opens](https://techcommunity.microsoft.com/blog/sqlserver/all-about-sql-drivers-and-access-tokens/4004499), and expiry
does not close it. But long sessions with many statements have failed with *token expired*. The worker gets a new token
before it opens the next connection. A load that outlives its token is not tested yet.

**Test connection** runs on the worker and names what failed:

| Step | What it can say |
| --- | --- |
| Get a token | *worker-2 has no Azure identity*, or *its account is not in the group himds* |
| Reach the server | The address and the exact error, such as a firewall refusal |
| Log in | *The database refused varia-prod.* If that user is missing, you can copy `CREATE USER [varia-prod] FROM EXTERNAL PROVIDER;` |

**What connectors must allow now.** A connector asks Varia for a sign-in, and gets a password or a token with its end
time. It names the service the token is for, and asks again for each new connection. The token is handed over as an
ordinary string inside the worker, so extensions can use different versions of Microsoft's libraries.

**Left out for now:** AWS. Amazon S3 is planned as a later file store, and this can come with it.

## Another vault

A connection can say *password from our vault, at this path*. An extension then fetches it through the public [password
source](platform-extensions.md#the-core-decides-and-saves) interface, which comes with the first server.

- **The worker fetches it** when the execution needs it. It does not pass through the Varia Server,
  unless a step sends it to a host whose [runner calls out](platform-automation.md#how-it-works).
- **The vault and path are part of the connection,** and a worker tries them before a [change to
  it](platform-servers.md#changing-a-setting) goes live.
- **The worker needs its own way in,** best its service account or a certificate.
- **If the vault does not answer,** new steps wait and an alert opens. If a database refuses the login, the password is
  fetched once more for that step.

Until there is an extension for your vault, a Script can fetch the password. It must use it in the same step and never
return, log or save it.
