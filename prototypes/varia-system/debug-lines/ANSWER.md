# Stop on a line of C# that Varia compiled

## Question

Can a real debugger stop on a line of C# that Varia compiled and loaded separately, show the call stack and local
variables, and go on, on Windows, Linux and a Mac? None of the debuggers in [Which debugger for C#
lines](../../../docs/platform-designer.md#which-debugger-for-c-lines) had been tried.

## Answer

**Keep.** DNCDbg did all of it on the three systems, with the debug files that the compile program of
[S0-08](../extensions/) writes. Nothing had to change there.

- **Attach your own editor: nobody has tried it yet.** The steps are in [ATTACH.md](ATTACH.md), see
  [below](#by-hand-attach-your-own-editor).
- **DNCDbg 1.4.1: works on Windows, Linux and a Mac,** if Varia follows the rules below. A Mac also
  needs a special signature.

What a script saw, over the debugger's protocol, on each system:

- It attached to a process that had already run the code, and stopped at the named line. The call stack, the local
  variables and the path of the source were right, and the hash of the source was that of the file on the disk.
- It stepped into another extension that the first one calls, showed both in the call stack, and stepped out.
- It stepped over a wait (`await`), and the local variables from before the wait were still there.
- The code was changed, compiled and loaded again in the same process. It stopped at the moved line of the new file,
  with the new local variable. The old code, still loaded, did not stop there.
- It left, the process went on to the right result, and a new debugger could attach.

### Rules for whoever builds on DNCDbg

1. **Tell it which version of a file you mean.** Without that, a breakpoint goes to only one of the loaded versions of a
   file, and by its source, the one at the lower memory address wins. In a first trial the old code got it and the new
   code never stopped. Two ways worked:
   - Send the SHA-256 of the file with the breakpoint, and remove the older breakpoints of that file first. This is
     enough if the text has changed. It is not if both versions have the same text, for example because only the
     extension below was changed. Then one breakpoint stops in one of them only.
   - Compile each version from its own copy of the source, and set the breakpoint in that copy, without the hash. This
     worked in every case here, and the text of an old version can still be shown. Varia must then translate between the
     copy and the author's file.

   An execution has a process of its own, so it normally has only one version of each file.
2. **Compile with `Debug` what somebody wants to stop in.** In optimized code that was loaded before the debugger came,
   no breakpoint stops. DNCDbg only writes a warning. If the debugger is there before the code is loaded, it stops there
   too: by its source, DNCDbg turns the optimization off by itself for all code with debug files that is loaded later. So
   expect such code to run slower then. I did not measure how much. The option `suppressJITOptimizations` is only for
   code without debug files.
3. **End the debugger yourself after it has left.** On the Windows PC, 2 of 200 debuggers were still running 5 seconds
   after they had said that they were done. The next one could attach both times. Trials on GitHub's Windows, Linux and
   Mac showed the same now and then. The script that counted this is no longer in the folder.
4. **On a Mac, do not leave right after attaching.** See below.

### What a Mac needs before a debugger may attach

- **The program must be signed with the right `com.apple.security.get-task-allow`.** Microsoft's `dotnet` is, so a
  process started as `dotnet <file>.dll` needs nothing more. A program of our own is not: the .NET SDK signs it without
  that right. With the right added it worked. A hardened program worked too, but it had two more rights:
  `com.apple.security.cs.allow-jit` and `com.apple.security.cs.disable-library-validation`. Nobody needs a certificate to
  try this, an ad hoc signature is enough.
- **Without that right, macOS asks a person for a password.** The attach fails after 15 seconds. As long as the question
  is open, no debugger gets into any other process on that Mac either, not even into `dotnet`. This happened although
  developer mode was on, the user was in the group `_developer`, and System Integrity Protection was off. I did not see
  the question itself: `SecurityAgent`, which shows it, started at that moment, and nobody can answer it there.
- **A debugger must stay for a moment.** If it left at once or 100 ms after attaching, no other could attach to that
  process again (error `0x800700b7`). After 300 ms or more it always worked. From the source of .NET's `dbgshim` I
  conclude that the names of two semaphores stay behind. The script waits for 2 seconds.
- **The debugger is signed ad hoc and not checked by Apple.** `spctl` rejects it, but it started from the command line
  on GitHub's Mac, also with the mark that a browser puts on a download. A Mac that a person uses may refuse that.

## Numbers

What decides is that every case passed: 13 on each system, and 4 more on the Mac. These times decide nothing. A *step*
is from the request to the next stop with its call stack and variables. Each number is from one run with six of both,
with four sessions side by side. The Mac had six more attaches in the second command: 63 ms, 82 ms.

| Machine | Attach, middle and worst | One step, middle and worst |
| --- | --- | --- |
| Windows PC | 144 ms, 301 ms | 9 ms, 73 ms |
| GitHub, Windows | 156 ms, 336 ms | 7 ms, 84 ms |
| GitHub, Linux | 132 ms, 165 ms | 110 ms, 307 ms |
| GitHub, Mac | 76 ms, 239 ms | 8 ms, 153 ms |

How soon a debugger may leave again on a Mac, with a new process for each row of tries. This came from a trial that is
no longer in the folder, in [this run](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52059001415):

| Left after | Processes | Attached again |
| --- | --- | --- |
| At once | 3 | 0 of 9 |
| 100 ms | 3 | 0 of 9 |
| 300 ms, 1 s and 2 s | 9 | 27 of 27 |

## Machine and versions

- Windows PC: Intel Core Ultra 9 285K, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300, .NET 11.0.0
- GitHub's machines, each with the .NET SDK 11.0.101. The hardware is what a later run printed. The disks were not looked
  up:
  - `windows-latest`: Windows Server 2025, build 26100, x64, AMD EPYC 9V74 80-Core Processor, 4 processors, 16 GB memory
  - `ubuntu-24.04`: Ubuntu 24.04.5, x64, AMD EPYC 9V74 80-Core Processor, 4 processors, 16 GB memory
  - `macos-latest`: macOS 26.7.3, Arm64, Apple M1 (Virtual), 3 processors, 7 GB memory
- DNCDbg 1.4.1, MIT, the files and hashes in [dncdbg.json](dncdbg.json). Node.js 24

On Linux, `ptrace_scope` was 1, the default of Ubuntu, and nothing had to be changed.

## Run it again

`node prototypes/varia-system/run.mjs debug-lines`. It needs Node.js 24, the .NET 11 SDK and the internet. It downloads
DNCDbg into the ignored folder `artifacts/` of this proof, refuses a file with another hash, and installs nothing. **On
your own Mac** the second command leaves a question for a password open. Cancel it.

## Not tried

- Visual Studio, VS Code and Rider. Whether they have the same trouble with two versions of one file is not known
- The other two debuggers of the design, netcoredbg and SharpDbg, because DNCDbg did not fail. Nor DNCDbg 1.4.2, which
  came out on 2026-12-26
- A hardened program on a Mac with `get-task-allow` alone, or with only one of the other two rights
- Whether Apple accepts a program with `get-task-allow` that is signed for others and checked by Apple (*notarized*).
  Look into this before Varia ships its own engine program for a Mac
- Answering the question for a password on a Mac, a Mac with an Intel processor, and one with System Integrity
  Protection on
- Windows and Linux on Arm64, Linux without glibc, a process of another user, and a process in a container
- Conditions on breakpoints, stopping on an error, changing a value, several threads that stop at once, and large values
- A pause that lasts long, with a transaction open
- Taking a changed extension out of memory while a debugger is attached

## What would change in the design

No decision changes. In [Which debugger for C# lines](../../../docs/platform-designer.md#which-debugger-for-c-lines):

- "I have tried none of them." would become "DNCDbg was tried on Windows, Linux and a Mac, and works. The others were
  not."
- After "Later, Varia ships DNCDbg." it would add: "Varia then tells it which version of a file it means, and code that
  you want to stop in is compiled for debugging."
- It would add: "On a Mac, a debugger can attach only to a program whose signature allows it. Varia's own engine program
  needs that right, or is started through Microsoft's `dotnet`."

## By hand: attach your own editor

**Done by nobody.** No person has attached Visual Studio, VS Code or Rider yet. The steps are in [ATTACH.md](ATTACH.md).
A script has tried only the part without an editor: the process starts, runs the code, and runs the changed code after
Enter. Whoever does the rest writes here the editor and its version, the system, and what differed from the steps.
