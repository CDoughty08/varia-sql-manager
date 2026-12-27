# Compile and load an extension on three systems

## Question

Can Varia compile C# source by itself, in a process that then ends, and load each extension apart from the others, in the
same way on Windows, Linux and a Mac? This is the point *Extensions* of [the gate of stage
0](../../../docs/platform-proposal.md#the-gate-of-stage-0), and steps 2 and 5 of [how an extension is written, compiled
and deployed](../../../docs/platform-extensions.md#written-compiled-and-deployed-in-varia).

## Answer

**Keep.** The same source compiled and ran on all three systems, and all of them behaved the same:

- The compile program worked with a copy of .NET that has no SDK. It brings the reference files and the generators of .NET,
  and all of it takes 24 MB.
- Two extensions used version 1 and version 2 of one library at the same time, and each reported its own.
- An extension that builds on another got an object from it, cast it to its real type and used it, together with the
  library of the other one. With a second copy of the other extension the same cast failed, so the test would notice that.
- SQLite's native library came from the folder of the extension. Microsoft's SQL Server driver, which has a different file
  for Windows, was loaded with the right one.
- Source with 200,000 nested parentheses overflowed the stack of the compiler. Only its process ended, the caller got an
  error, and the next compile worked. A compile over its time limit was ended too.
- A package with a build script, an analyzer and a source generator was used, and none of them ran. In an ordinary
  `dotnet build` with the same package all three ran.
- A changed extension was loaded beside the old one, both worked, and the old one could be removed from memory.

Five things for those who build on this:

- **C# 14, not 15.** The compiler package of the repository, 5.0.0, knows C# up to version 14. The SDK for .NET 11 has C# 15
  as its default. The generators of .NET 11 ask for compiler 5.0 or newer, so 5.0.0 just fits. A later .NET may need a newer
  package.
- **A fresh compiler process takes more than a second** even for the smallest file. S0-14 wants a changed expression to run
  within 2 seconds.
- **Removing an extension must wait for its code.** After an explicit unload, code that still ran failed as soon as it
  needed a library for the first time. So the loader has no unload, and .NET removes an extension after its `Extension`
  object is dropped. Dropping it has the same effect as an unload: an object of the extension that is still in use does not
  keep it usable, and fails in the same way. So whoever runs code of an extension must keep its `Extension`. The part that
  finds libraries must not hold the extension itself, or it stays in memory for ever.
- **Two extensions with one library each load their own copy,** also if the files are the same, and .NET takes the types for
  different ones. A third extension can build on both, also if the versions differ, but not use that library itself: the
  compile refuses it, even if the code would use only one of the two copies. The author can put the library into an
  extension of its own, and all three build on that. A Script that builds on two connectors and uses types of a package that
  both bring will meet this, so connectors that hand out types of one package should share it in this way.
- **A library that a package needs only when it runs stays with its extension.** The compiler does not get it, so the
  loader does not give it to an extension above either. That one can bring its own version. Microsoft's SQL Server driver
  has several such libraries.

The compile does not see two faults, which then come when the code runs. One is an object that goes from one extension to
another as `object`: the cast fails. The other is a package that has types of a library in its public methods, but calls that
library needed only for running. That is a mistake in the package, and it was not tried.

## Numbers

They decide nothing. Each compile ran nine times, each in a new process. Each load ran 80 times, from eight folders in turn.
The first value is the middle one, the second the worst.

| Machine | Extension | Compile | Most memory of the compiler | Load and first call | Memory for each one loaded |
| --- | --- | --- | --- | --- | --- |
| Windows PC | One small class | 1402 ms, 1434 ms | 95 MB, 95 MB | 3.0 ms, 7.0 ms | 56 KB |
| | With two generators | 1630 ms, 1822 ms | 123 MB, 124 MB | 10.4 ms, 40.5 ms | 139 KB |
| | With SQLite | 1699 ms, 1810 ms | 101 MB, 102 MB | 63.4 ms, 159.8 ms | 710 KB |
| GitHub, Windows | One small class | 1748 ms, 1789 ms | 94 MB, 94 MB | 1.1 ms, 5.5 ms | 35 KB |
| | With two generators | 2377 ms, 2394 ms | 127 MB, 127 MB | 13.9 ms, 18.2 ms | 130 KB |
| | With SQLite | 2053 ms, 2631 ms | 100 MB, 102 MB | 59.3 ms, 69.5 ms | 707 KB |
| GitHub, Linux | One small class | 1822 ms, 1853 ms | 110 MB, 110 MB | 0.9 ms, 1.1 ms | 51 KB |
| | With two generators | 2376 ms, 2402 ms | 147 MB, 147 MB | 12.4 ms, 17.9 ms | 151 KB |
| | With SQLite | 2094 ms, 2109 ms | 118 MB, 118 MB | 50.2 ms, 57.4 ms | 624 KB |
| GitHub, Mac | One small class | 1651 ms, 1762 ms | not known | 0.8 ms, 1.9 ms | 92 KB |
| | With two generators | 1972 ms, 2103 ms | not known | 12.3 ms, 20.1 ms | 147 KB |
| | With SQLite | 1892 ms, 2139 ms | not known | 56.4 ms, 284.8 ms | 632 KB |

.NET does not say on a Mac how much memory a process had at most. The memory for each one loaded is the growth of the whole
process, divided by 80. It is rough. Other programs were running on the Windows PC. All rows are from before the
compile program looked for two copies of one library and before the last changes to the loader. The workflow measures again
in each run and writes it in its log.

## Machine and versions

- Windows PC: Intel Core Ultra 9 285K, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300, .NET 11.0.0
- GitHub's `windows-latest` (Windows build 26100, x64, 4 processors), `ubuntu-24.04` (Ubuntu 24.04.5, x64, 4 processors)
  and `macos-latest` (macOS 26.7.3, Arm64, 3 processors), each with .NET 11.0.1. GitHub does not name the disks
- Microsoft.CodeAnalysis.CSharp.Workspaces 5.0.0, Microsoft.Data.Sqlite.Core 11.0.0, SQLitePCLRaw.bundle_e_sqlite3 3.0.5 with
  SQLite 3.53.4, Microsoft.Data.SqlClient 7.1.2

## Run it again

`node prototypes/varia-system/run.mjs extensions`. It needs the .NET 11 SDK, for the test and for fetching packages, and
nuget.org. [README.md](README.md) says how to use the code from another proof.

## Not tried

- Fetching packages without the .NET SDK. Here `dotnet restore` does it. No page says how Varia will
- An extension that was compiled on one system and runs on another. Each system compiled its own
- Windows and Linux on Arm64, a Mac with an Intel processor, and Linux without glibc, such as Alpine
- Two extensions that each bring their own version of one native library, and removing an extension with a native library
- A real query on SQL Server (S0-13), a debugger (S0-22), and a compiler process that is kept or prepared to start faster
- A limit for the memory of the compiler
- An extension that ends the process that loaded it. The design gives it a process of its own

## What would change in the design

No decision changes. One sentence in [Extensions](../../../docs/platform-extensions.md) promises a little too much with
today's compiler package: "They have the full C# language" would be "They have the C# language up to the version that Varia's
compiler knows". With a newer compiler package it can stay as it is, which is for the owner to decide.
