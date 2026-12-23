# Keepers (parked)

Part of the [platform proposal](platform-proposal.md). **Parked by the owner on 2026-12-22.** Varia uses [one simple
key](platform-secrets.md) instead. Keepers may come back later as an extension that people choose to install. This page
keeps the design for that day. Other pages no longer follow it.

You do not need DKG, or a commercial service. DKG creates a shared *key pair*. A stored password needs only a shared
*secret*, and [splitting one](#splitting-without-special-mathematics) needs nothing that a quantum computer could break.

## How it works

1. **Saving.** Your computer encrypts the password with a fresh AES-256 key. It [splits that
   key](#splitting-without-special-mathematics) among small independent services called **keepers**, usually three with
   any two enough. Each piece is encrypted to one keeper with ML-KEM-1024. You sign the finished record. It names the
   secret, its environment, its version and its keepers, says how many are needed, and holds a fingerprint of the key and
   of each piece, so that a changed one is noticed. PostgreSQL stores only the result.
2. **Running.** The worker asks the keepers. Each one checks for itself: is this release signed as its environment
   requires (in development, is this unsaved bundle signed by its author), does it allow this secret at this address,
   was the secret saved by someone who may, is this worker enrolled for that pool, does a ticket signed by the server
   give it this execution, and is the request signed by the worker and new? If an answer is lost, the worker makes a new
   request.
3. **Opening.** Each keeper sends its piece, encrypted the same way, to a key that this worker process made for
   this execution and signed. The server relays messages it cannot read. Only the worker combines the pieces, in memory.
   It checks each fingerprint first, so a wrong piece is refused and the faulty keeper is named.

With keepers on separate hosts, the server never holds a whole key or a connection password. With one keeper beside the
server, whoever controls that host can open everything. A small trial on Windows and Linux worked: any two keepers could
open a secret, one could not, and ten kinds of misuse were refused. Opening took under 20 ms before network time. That
shows that the parts fit together, not that the design is safe.

## Post-quantum only

For keepers, everything
Varia itself designs uses these methods and no others:

| For | Method | Standard |
| --- | --- | --- |
| Encrypting data | AES-256 | FIPS 197. [NIST expects](https://csrc.nist.gov/projects/post-quantum-cryptography/faqs) AES-256 to stay safe |
| Sending a key to someone | ML-KEM-1024 | [FIPS 203](https://csrc.nist.gov/pubs/fips/203/final) |
| Signing | ML-DSA-87 | [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) |
| Fingerprints, and making one key from another | SHA-384, HKDF | FIPS 180-4, SP 800-56C |

FIPS 205 (SLH-DSA) is a second way to sign. [.NET lacks it on
Windows](https://learn.microsoft.com/en-us/dotnet/standard/security/cross-platform-cryptography), so I leave it out.

**Without an older method beside it.** An earlier draft encrypted each piece with ML-KEM-1024 *and* P-384, which a quantum
computer would break. The rules allow both ways:

- **NIST** [allows a hybrid](https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-227.pdf) and requires
  none.
- **The NSA** [does not require one](https://media.defense.gov/2022/Sep/07/2003071836/-1/-1/1/CSI_CNSA_2.0_FAQ_.PDF)
  (October 2026), and warns about the extra complexity.
- **Germany** is reported to [recommend a
  hybrid](https://postquantum.com/security-pqc/bsi-tr-02102-cryptographic-guideline-update/).

Dropping P-384 loses the insurance: if someone finds a weakness in ML-KEM, a stolen backup could be opened. New [research
on this kind of mathematics](https://github.com/anthropics/formal-math/tree/main/lattices) appeared in November. Its
authors say it is not practical against ML-KEM, and [NIST remains
confident](https://www.nist.gov/pqc/nist-statement-implications-recent-research-cryptographic-security). What you gain is
a simpler design on .NET's `MLKem` class, while its hybrid class is still marked experimental. The owner asked for
post-quantum only, so the design has no P-384. Every stored secret names its method, so a change later is possible.

### Splitting without special mathematics

I found nothing about Shamir's method, the usual way to split a key, in NIST's [key generation
rules](https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-133r2.pdf) or its December 2026 FIPS 140-3
guidance. There is a simpler way for two of three:

- For each **pair** of keepers (A+B, A+C, B+C), make a random number as long as the key. One keeper gets the number. The
  other gets the key combined with it by XOR. Either half alone says nothing.
- That makes six pieces instead of three. Three of five people for the recovery key makes 30.
- XOR is one of NIST's three approved ways to combine keys. Whether a testing laboratory accepts splitting this way too
  is my reading, not a ruling.
- Two keepers can make the pieces for a new third one without any of them learning the key. I checked this for every
  combination of bits, with keepers that follow the rules. It still needs the written proof.

### What FIPS 140 means here

FIPS 140 approves encryption *modules*, not products. [Microsoft says the
same](https://learn.microsoft.com/en-us/windows/security/security-foundations/certification/fips-140-validation) about
Windows. So Varia can say *uses only approved methods, from the operating system's module*, never *FIPS validated*.

| System | ML-KEM and ML-DSA in .NET 11 | FIPS 140-3 |
| --- | --- | --- |
| Linux, OpenSSL 3.5 or later | Yes | [Validated in November 2026](https://csrc.nist.gov/projects/cryptographic-module-validation-program/certificate/5586), if you install that exact module |
| Windows 11 24H2, Server 2025 | [Announced](https://techcommunity.microsoft.com/t5/microsoft-security-community/post-quantum-cryptography-apis-now-generally-available-on/ba-p/4469093), but .NET's own page names only test builds of Windows. It worked on one newer PC | [Being tested](https://csrc.nist.gov/projects/cryptographic-module-validation-program/modules-in-process/iut-list), not validated |
| macOS | No. [Planned for .NET 12](https://github.com/dotnet/runtime/issues/116454) | Not relevant yet |

Until then a Mac can design graphs and run them locally, but not save a secret or sign a release.

**Signing keys.** The YubiKey that can sign with ML-DSA is [still in beta](https://www.yubico.com/pqc-beta-program). So
an approver's key is first a file on their computer, encrypted with a passphrase. Malware there could copy it, which a
security key prevents. Move to security keys once they are on sale.

### Every store and link

| Store | Protected by |
| --- | --- |
| Connection passwords | AES-256. The key is split, and each piece encrypted with ML-KEM-1024 |
| Stages and captured rows | AES-256, keys with the keepers |
| History, logs, settings, jobs, releases | Not encrypted by Varia. Use BitLocker, LUKS or your storage. They never hold a stored password on purpose |
| Backups | Connection passwords as above. The whole file with AES-256 and the server key, which is not in the backup. Stages are left out |
| The server's own secrets | AES-256 with the [server key](platform-operating.md#backup-and-restore), a file on the server's host |
| Keepers' own keys | AES-256, through the operating system's key store |
| Laptop | The operating system's key store |

| Link | Protected by |
| --- | --- |
| Desktop, worker, keeper to server | TLS 1.3 with ML-KEM. Passwords inside are encrypted again for the receiver |
| Releases, administrators' lists, tickets, keeper answers | ML-DSA-87 signatures |
| Server to PostgreSQL | TLS with ML-KEM, set in [`ssl_groups`](https://www.postgresql.org/docs/current/runtime-config-connection.html) |
| Worker to your databases and web services | Whatever the other side offers |
| Worker to hosts over SSH | OpenSSH [uses a hybrid by default](https://www.openssh.com/releasenotes.html) since 9.0, and one with ML-KEM since 10.0. Host and user keys are often older |

Windows supports ML-KEM in TLS but [leaves it
off](https://learn.microsoft.com/en-us/windows/win32/secauthn/tls-supported-groups-in-windows-11-24h2-and-later). The
setting is for the whole machine, so setup shows the command and you run it. .NET cannot report what a connection used,
so Varia shows *configured*, not *proven*.

### What "only" cannot cover

- **Certificates for HTTPS.** One with ML-DSA [worked on
  Linux](https://strathweb.com/2026/03/pure-post-quantum-cryptography-tls-with-asp-net-core/) in someone else's test. I
  found no support in Windows' own TLS. An ordinary certificate still protects today's connection. It would have to be
  replaced before a quantum computer exists.
- **Sign-in** through Entra or another provider, Kerberos and passkeys: their owners choose the method.
- **SQL Server's own encryption.** I found no statement from Microsoft about post-quantum TLS there.
- **Browsers,** for the later web version. They mostly offer a hybrid, so that link must accept one.

## Your three threats, and a fourth

| Threat | What happens |
| --- | --- |
| Stolen backup | Useless without two keepers' own keys, or the recovery key. Rune never puts either in its backup. A copy of a keeper's whole machine is different, and counts as a stolen keeper |
| Departing colleague | Can open nothing new once their access is ended and every keeper has confirmed the administrators' new list without them. Passwords they have already seen must be changed, and Varia lists them |
| Compromised server | Cannot read connection secrets if the keepers are on separate hosts. It can still start any approved release that has not been withdrawn, even an old one, at any time and with any inputs it allows, fake the answer to a step waiting for approval, stop work, or show false screens |
| Compromised worker | Can read the secrets of the executions assigned to it. No design avoids this, because it has to log in. If the server is compromised too, it can read every secret allowed in its pool |

## What makes it hold

- **Everyone checks the signatures.** Desktops, workers and keepers all pin the administrators' keys, confirmed outside
  the server when they join: a one-time code from an administrator's own computer is typed on the new machine. Otherwise
  a compromised server could hand out its own keeper keys and collect the next password.
- **Signed rights.** A signed list says who may approve releases, save secrets and sign unsaved work, per environment
  and project. It also names the keepers and any worker that has been shut out. It says which environments are
  Production, which need a person's signature or a second person, which block debugging, and which releases are
  withdrawn and must never run again. The server's own screens cannot change it. Each list names the exact one before
  it, and keepers accept no other. Keepers and workers refuse one older than the newest they have seen, and your
  computer asks the keepers which is newest before you sign or save.
- **A removal is confirmed.** A compromised server could hold a new list back. So each keeper sends a signed receipt for
  that exact list to the administrator's computer, and the removal shows as *not yet in force* until all have answered.
  After that, neither a restored database nor a compromised server can undo it. A changed password is confirmed the same
  way. While a keeper is down, executions carry on but these changes wait. If it stays silent, an administrator can
  carry the list to it as a file, or sign a list that replaces that keeper, which the others confirm.
- **The list expires** and must be renewed. An expired list blocks new approvals and new secrets only. Releases already
  approved keep running. Each keeper remembers which ones it accepted while the list was valid, because the date in a
  signature is only what the signer claims.
- **People leave safely.** Removing someone shows every secret and release they signed. The remaining people countersign
  those in the same step, so tonight's jobs keep running. If their key may have been stolen, anything signed since it
  was last known to be safe stops until someone has reviewed it. If they held part of the recovery key or ran a keeper's
  host, that part or that keeper is replaced too.
- **No lockout.** One person starts with their own key plus a printed one. Teams need two of three. Setup refuses any
  arrangement where losing one key blocks all future changes.
- **Keepers can be replaced.** Survivors rebuild a lost keeper's pieces for the new one named in the administrators'
  list. No keeper may learn the key on the way, and each piece is checked against its fingerprint before the old record
  is replaced. If a keeper was stolen, or you do not know where its disk and backups are, everything is encrypted again
  on a signed order from the administrators. How to do that without one computer reading every password is still to be
  settled.
- **A restarted keeper may have been restored** from an old copy, and forgotten a removal. So it gives nothing until
  both other keepers, or an administrator, have confirmed the newest list. A single keeper cannot tell, so restoring one
  ends with an administrator confirming the list.
- **Workers are signed in.** Any pool that receives secrets needs an administrator's signature on each worker, or on a
  key that admits short-lived workers to that pool until a date. Otherwise a compromised server could enrol its own
  worker. Never keep that key on the server, and guard it like a password, because whoever has it can join the pool.
- **Refreshed tokens.** A signed release can let one step replace one named secret, and nothing else. This path was not
  in the trial, so it stays off until it has passed the same seven steps.
- **Fleets.** A release can allow a named group of hosts, vouched for by a certificate or SSH authority, so new machines
  do not need a new approval. Whoever controls that authority can then receive those passwords. This stays off too,
  until it has passed the steps.

## Sizes

| Installation | Keepers | Protects against |
| --- | --- | --- |
| Laptop | The system's own key store | Other users of the machine, a copied database |
| One host | One, under its own account | A stolen database backup, and a departed colleague who cannot reach that host |
| Three hosts | Two of three | Losing or compromising any one host |
| Three hosts, separate administrators | Two of three | Also one dishonest administrator |

If a worker cannot reach two of the three keepers, new steps wait and raise an alert rather than fail. Permanent loss is
covered by a separate recovery split, such as three of five people, or one printed key. Together with a backup and the
server key, it opens everything, so keep both keys away from the backups. Recovery must pass the same seven steps.

## What it does not cover

- **The server's own secrets:** its certificate, sign-in, storage, webhook checks and alert mail. The [server
  key](platform-operating.md#backup-and-restore) locks them. Varia lists them, and none may open customer data. Events
  that need a customer connection, such as watching a folder, are checked from a worker instead.
- **Stages and captures** are copies of customer data, so their encryption keys go to the keepers too. Which executions
  may open them, as after a retry, and how a browser user views those rows are still to be designed.
- **A false database.** Keepers check the address, not who answers there. So in Production they refuse a stored password
  for a connection whose signed settings do not check the database's certificate, unless the administrators allow it for
  that connection. Setup makes it easy to accept one exact certificate, such as one your SQL Server made itself.
  Elsewhere, someone on the network could pose as the database and collect it.
- **The web version,** when it comes. Its pages come from the server, so secrets are entered only in the desktop app or
  command line.
- **Macs** cannot save a secret for a server, sign a release or a list, be a keeper or run a worker that receives secrets
  until .NET supports ML-KEM there. Use Windows or Linux for that.

## How we prove it is safe

Here *prove* means seven steps, and each of them can fail. Together they are strong evidence, not certainty. Until all
have passed, keepers refuse passwords for any environment marked Production.

| Step | Who | It passes if | If it fails |
| --- | --- | --- | --- |
| 1. Write it down | The project | Every message, check and refusal is listed, and every promise names the check behind it | The design is not finished |
| 2. Search the design for attacks | The project, with a specialist | The search finishes and finds none, within published limits. With any check removed it finds one, or we publish what else stops it | Change the design. No keeper is written yet |
| 3. Read it twice | Someone outside | A small second program, written from the text alone, accepts and refuses the same test messages as ours | Find which is wrong. If the text was unclear, repeat steps 1 and 2 |
| 4. Test the code | The project | Every test passes, and switching off any one check makes a test fail | The change is not accepted |
| 5. Attack it | The project | Every attack is stopped or shows in a keeper's own log, as step 1 promises | Fix it, and add the attack to step 2 |
| 6. Outside review | Someone from outside who knows this field, not found yet | They read every check, and what they call serious is fixed and rechecked | Test passwords only |
| 7. Open slowly | Five installations that we do not run | Three months of daily use without a serious fault. Each has restored a backup, removed a person and lost a keeper | Fix it and start the three months again |

**The steps run twice.** The first round is for one keeper beside the server. It covers a stolen database backup and a
departed colleague, but not a compromised server. The second, for three keepers on separate hosts, adds that.

**The design.** Step 2 uses a *model*, a short description of the messages and rules. Two free programs, ProVerif and
TLA+, search it for attacks. The attacker may control the network, the server, a worker, the build system, old backups,
a former colleague's key and one of three keepers. Such a search found [flaws in Signal's published
design](https://www.usenix.org/conference/usenixsecurity24/presentation/bhargavan), though its app was not exposed. We
include recovery, old formats and the details stored beside a password, where [password managers
failed](https://www.helpnetsecurity.com/2026/02/17/password-managers-weaknesses-vault-attacks/).

**The code.** Desktop, worker and keeper share one small library for all of this. The operating system does the
encryption. We write the splitting, the rebuilding of a lost piece, the messages, the checks and the keeper's memory. A
test can try every case of the splitting, but not of its random numbers, so reviewers must read that part. Rebuilding also
needs a written mathematical proof that nobody learns the key.

**The tests** use right answers published with the standards, damaged messages, wrong clocks, old lists and restored
keepers. They run again after updates to .NET, Windows and OpenSSL, the Linux encryption library.

**The review** is published, with the days spent and the parts not read. It can be wrong: [one
review](https://cure53.de/audit-report_privy-sss-library.pdf) asked for a change that was later
[undone](https://github.com/privy-io/shamir-secret-sharing/pull/22). Nobody has offered to review ours yet. If that is
still so when [stage 3](platform-proposal.md#build-order) starts, the owner decides what to do. Production stays closed
meanwhile.

### Before all steps have passed

Connections with **no stored password** need no keeper: a Windows service account, Kerberos or a managed identity.

Until the code is reviewed, use test passwords only. In step 7, keepers may hold real ones for Development and Test,
where anyone who may run unsaved work can write code that reads them. Keepers cannot recognise a real password, so setup
says this too. Leaving off the *Production* mark also removes this protection.

One exception: keepers hold the keys to Production's Stages from the start. The only other place is the server, which is
no safer.

### After release

A new way to encrypt or split repeats all seven steps. A changed message or check repeats steps 1 to 5, and an outsider
reads the difference. A fix that only refuses more ships after steps 4 and 5, and is reviewed afterwards.

After a flaw we publish a notice, which Varia also shows, with what to encrypt again and which passwords to change.

### What stays unproven

- **The model is not the code.** It treats encryption and splitting as perfect.
- **Tests and reviews** find only what someone thought to look for. A quiet preview shows only that nobody reported a
  fault.
- **Memory and timing.** .NET cannot promise that a password is wiped from memory, or that a calculation always takes
  equally long.
- **What the design trusts:** at least two of three keepers, or the only one. Also the recovery key, the administrators'
  keys, the computer where you type the password, and the build system.

### Still to be settled

These must have an answer before step 2:

- How everything is encrypted again after a keeper is stolen, without one computer reading every password.
- Where a person's ML-DSA signing key is kept until security keys support that method.
- How a retry gets the keys to the Stages of the execution it takes over.
- Which Windows versions really support the encryption. Microsoft's pages do not agree, so we test it first.

## A vault you already run

If your company keeps its passwords in OpenBao, Akeyless, CyberArk or a cloud vault, an **extension** can link it. A
connection then says *password from our vault, at this path*, and Rune stores no copy. This is for connections only. The
server's own secrets, such as the one for alert mail, stay on the server.

- **The worker fetches it,** when the execution needs it. The password never passes through the Varia Server. Some
  vaults make a new database login each time they are read. If yours does, set that on the connection, and its page says
  so.
- **If the vault does not answer,** new steps wait and an alert opens, as with keepers. Steps that already have the
  password carry on. If a database refuses the login, the password is fetched once more for that step, because the vault
  may have changed it. If it is the same, nobody tries it again, so that the account is not locked. A retry always
  fetches it again.
- **The vault and path are part of the signed release,** so a hacked server cannot point the connection somewhere else.
- **The administrators sign for the extension too,** by its exact version, in the same signed list as everything else.
  Each worker checks that before it runs the extension. Otherwise a hacked server could send its own version and collect
  the passwords.
- **The worker needs its own way into the vault,** best its service account or a certificate. If that is a password, it
  goes in the keepers.
- **A wrong path is found early.** Once a release is signed, and before it goes live, a worker tries each path and
  reports only whether it worked. If one fails, the release is held and an alert names the path. Whoever is deploying
  can still let it go live. A rollback gets the same check, because it brings back the old paths.
- **The vault's protection applies, not ours.** Keepers check the release and the worker. Most vaults check only who is
  asking, so any code on that worker may be able to fetch what the worker can. The connection is marked *outside vault*,
  and its page says this. When someone leaves, end their access in the vault as well. Varia cannot list the passwords
  they have seen there.

Keepers use the same [password source](platform-extensions.md#the-core-decides-and-saves) interface, which comes with
the first server, so a link to another vault can be written from then on. Until there is one, a Script can fetch the
password. It must use the password in the same step and never return, log or save it. To Rune it is an ordinary value,
and whatever a step returns is kept in history and in backups.

## The open alternatives

Two open tools do keep a key split. SOPS key groups split the key of an encrypted file, and Clevis can be set up to need
several Tang servers for each unlock. Neither checks which release, run or worker is asking, which is the part Rune
needs, and Tang is not post-quantum. The fuller products are these:

| Option | Licence | Why not as the core |
| --- | --- | --- |
| OpenBao | MPL-2.0 | The best open vault. Split keys only matter at start-up, and each running server then holds the whole key |
| Infisical | MIT, with paid parts | One root key on the server |
| Conjur open source | LGPL-3.0 | One master key on the server |
| Akeyless | Commercial | Pieces stay apart, but the gateway or client briefly combines a working key. This is the vendor's own description |
