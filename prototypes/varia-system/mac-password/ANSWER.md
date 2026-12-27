# Save a password from a Mac

## Question

Can Varia bring its own OpenSSL 3.5 to a Mac, call it from .NET, and send passwords that .NET's own classes on Windows can
open, and the other way round? .NET 11 cannot reach the needed encryption on a Mac. This is the row *Save a password from a
Mac* of stage 0, and it tests [Windows, Linux and Mac](../../../docs/platform-secrets.md#windows-linux-and-mac) and [the
methods](../../../docs/platform-secrets.md#the-methods).

## Answer

**Keep.** All of this is from GitHub's Mac with Apple silicon. No other Mac was used.

- **All passwords opened.** The Mac encrypted 1,000 passwords for 1,000 keys of the Windows side, and all opened there. The
  same number in the other direction opened on the Mac. Before that, each side accepted all 1,000 signatures of the other.
- **Every changed byte was refused,** at every place of the key, its signature, the signing key and each part of a password,
  with two different changes for each byte. So was one byte too many or too few, a signature made for something else, a key
  under another server's name, and a password for another server.
- **The program used this copy.** The machine has two others: Homebrew's, which had exactly the same version 3.5.10, and
  Apple's LibreSSL. macOS says that all 24 functions that the program calls are in the file that was built here. The library
  itself names the settings folder that only this build has.
- **Loading needed no extra step on GitHub's Mac.** The linker signs the file by itself, with a signature that names nobody
  (*ad hoc*). In phases 2 and 3 the same file came from another machine as a file of the run, and loaded as it was. With the
  signature removed, macOS refused to load it. So whoever changes the file after the build must sign it again.

For those who build on this:

- **Load the file by its full path, and look up every function in that library.** Apple's `/usr/lib/libcrypto.46.dylib` was in
  the .NET process before the program loaded anything, and has functions with the same names. A check of the version alone
  would not have noticed Homebrew's copy.
- **Build it so that it reads no settings file and loads no other library.** The options `no-autoload-config`, `no-dso` and a
  settings folder that does not exist are for that, and `build.mjs` has all of them. The library still reads environment
  variables. One is `OPENSSL_armcap`, which replaces what the library finds out about the processor when it loads.
- **A changed password part gives no error in ML-KEM.** It gives another secret, as the standard wants. Only AES-256-GCM then
  refuses it, so the two always belong together.
- **A real private key never leaves its machine.** Here the test keys go from phase 1 to phase 3 as a file of the run, which
  anyone can download for a week. They are made new for each run and protect nothing.

An earlier version of the test asked that no other libcrypto is in the process at all. That failed on the Mac, because of the
one from Apple. The test now asks where each called function is, and that the program added no other copy.

## Numbers

The numbers that decide: 1,000 of 1,000 passwords opened in each direction, and 0 changes were accepted.

| What was changed | Bytes, each changed in two ways |
| --- | --- |
| Encryption key | 1,568 |
| Signature | 4,627 |
| Signing key | 2,592 |
| Password: ML-KEM part, nonce, tag | 1,568, 12 and 16 |
| Password: text | 188 on Windows, 185 on the Mac |

The library is one file of 4.97 MB. Without the names of its inner functions it has 4.68 MB, and 2.29 MB packed. Building it
took 79 seconds.

The times decide nothing. Each is from 1,000 passwords of up to 100 characters. The worst one was always the first, when .NET
still compiles the code. GitHub gave the two jobs on Windows different processors, so do not compare their times.

| Machine | Work | Middle | Worst |
| --- | --- | --- | --- |
| GitHub, Mac, Apple M1 (Virtual) | Check the key and encrypt one password | 0.35 ms | 11.0 ms |
| | Open one password | 0.11 ms | 5.2 ms |
| GitHub, Windows, Intel Xeon 6973P-C | Check the key and encrypt one password | 0.44 ms | 5.2 ms |
| GitHub, Windows, AMD EPYC 9V74 | Open one password | 0.08 ms | 26.6 ms |

The build time and the times in the table are from [one run](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52046716224),
of commit 246a4cf7d. Later commits changed only comments and this page. Each run writes its own numbers and processors in the
log.

## Machine and versions

- GitHub's `macos-latest`: Apple M1 (Virtual), 3 processors, 7 GB memory, macOS 26.7.3, .NET 11.0.1. Here .NET says itself that
  it has no ML-KEM and no ML-DSA
- GitHub's `windows-latest`: 4 processors, 16 GB memory, Windows Server 2025 (build 26100), .NET 11.0.1. The processor changes
  from job to job. In this run it was an AMD EPYC 7763 for making the keys, an Intel Xeon 6973P-C for encrypting and an AMD
  EPYC 9V74 for opening
- GitHub does not name the disk of either
- OpenSSL 3.5.10, from the official release on GitHub, with the SHA-256
  `809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03`. Its license is Apache 2.0, as its `LICENSE.txt` says. It is
  built for macOS 15 or newer
- ML-KEM-1024 and ML-DSA-87 come from OpenSSL on the Mac and from .NET on Windows. AES-256-GCM comes from .NET on both

## Run it again

The whole proof needs a Mac and a Windows machine, so it runs in the workflow *Varia proofs*, on a PR that changes this
folder. **Re-run all jobs** there repeats it.

`node prototypes/varia-system/run.mjs mac-password` on one computer runs what it can and names the rest. On Windows that is
making the keys. On a Mac with Apple silicon it is the build, making the keys and all checks of the loaded library. It needs
the .NET 11 SDK, and on a Mac also Apple's command line tools and the internet.

## Not tried

- A Mac that a person uses. The owner has none
- What macOS asks or refuses when the file, or an app with it, was downloaded with a browser
- The file inside a signed and notarized app. With Apple's *hardened runtime*, an app loads only libraries signed by Apple or
  by the same developer, unless it asks for an exception. An ad hoc signature is then not enough
- The smaller file. It was measured and not loaded
- macOS 15, a Mac with an Intel processor, and a processor newer than the M1
- The other systems that would need the copy: Windows Server 2022, Windows 11 before 24H2, and Linux with an older OpenSSL
- .NET on Linux with OpenSSL 3.5 as the other side
- Remembering a server's signing key. In the design the computer remembers it [from the first
  sign-in](../../../docs/platform-secrets.md#saving-and-using-a-password). Here it comes in the same message as the key that it
  signs, and is compared with nothing. So the proof refuses a changed key, but not a whole new set of keys and signature that
  someone made under the same server name
- The Mac's key store, the Varia server and its protocol, and updating the library

## What would change in the design

No decision changes. In [Secrets](../../../docs/platform-secrets.md#windows-linux-and-mac), "**Not tested yet: a real Mac.** That
belongs in stage 0." would become "**Tested on a Mac with Apple silicon,** one of GitHub's: 1,000 passwords in each direction,
and every changed byte was refused. A Mac that a person uses was not tried."
