# Hello, the sample proof

This is a sample. It answers nothing about the design and shows how a proof is built, run and written down.

## Question

Can one proof run on Windows, Linux and a Mac, hand files from phase to phase, reach containers and open an Electron
page, and is its result honest about what failed and what did not run?

## Answer

**Keep.** All of it works in the proof workflow, and one computer runs the parts for its own system.

## Numbers

Only the time under [By hand: timing](#by-hand-timing). It decides nothing.

## Machine and versions

- By hand: Intel Core Ultra 9 285K, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300
- In the workflow: GitHub's `windows-latest`, `ubuntu-24.04` and `macos-latest`
- Node.js 24, .NET SDK 11.0.1xx, Electron 45.3.2, Microsoft.Data.SqlClient 7.1.2, SQL Server 2022 in containers

## Run it again

`npm ci` once, then `node prototypes/varia-system/run.mjs hello`. The timing: the same with `--by-hand`. Phases 2 and 3
need files from another system, so all of it runs only in the workflow, on a PR that changes this folder.

## Not tried

A fourth phase, `uses`, a start command for a container, a command that starts or stops containers itself, and a case by
hand inside a command that also runs in the workflow.

## What would change in the design

Nothing.

## Fails: 0.1 + 0.2 as double

`double` stores 0.1, 0.2 and 0.3 as the nearest binary fractions, so the sum is 0.30000000000000004. This is how the type
works on every system. With `decimal` the same sum is exact.

## By hand: timing

SHA-256 of 256 MB took 66 ms in the middle of nine rounds and 71 ms at the longest, on the PC named above.
