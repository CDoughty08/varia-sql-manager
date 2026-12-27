# Step through a Function node by node

## Question

Can the C# that Rune writes for a Function hold a stop point at each node, so that you pause there, see and change values,
and go on, without a C# debugger and without changing what the Function does? This is the row *debugger* of [stage
0](../../../docs/platform-proposal.md#build-order), and the sentence "This needs a prototype" in [What Rune does by
itself](../../../docs/platform-designer.md#what-rune-does-by-itself).

## Answer

**Keep.** Stop points changed neither the order nor the waiting of the five Functions that were tried. The C# was written by
hand in the shape that Rune could write. The Functions have loops, branches, waits, a cleanup lane, a call to another
Function, and one that calls itself.

- **It paused at every node, in the expected order, with the right values.** A client in the terminal, in another process,
  was compared with lists of nodes and values that were written by hand, not copied from a run. One loop has three turns,
  each with another value.
- **You can pause on a node, on a condition in C#, or right now.** From there you go one node further, into a call, out of
  it, or on. A Function that calls itself works too: one node further goes over the inner call.
- **A changed value shows in the result.** Only variables can be changed. Inputs and loop values are read only.
- **The results are the same with and without stop points,** and also when it pauses at every node. A stop point that is not
  used never gives up the thread, and neither does one that somebody watches but that does not pause.
- **Stop ends a paused Function, and its cleanup runs,** also if it is paused in the cleanup itself.
- **If the client dies, the Function does not stay paused.** It stops and cleans up, or goes on to its end, as chosen at the
  start. This was tried with a client that is killed, with Ctrl+C in its terminal, and with an input that ends, as with
  Ctrl+D.
- **A client that hangs does not hold it up either.** One that no longer reads but still says that it is there is not
  noticed. The Function runs on without it, but a pause then lasts until its longest time, here 30 minutes.

### Five items at once

| | The others run (tried as the normal case) | The others are held |
| --- | --- | --- |
| One item pauses | The other seven of eight servers ran to their end. The paused one keeps its place among the five | The other four stopped at their next node. What they were waiting for still ended |
| A pause that all reach | Five pauses, one for each item. A step moves one, and four stay. A sixth item does not begin | Not tried |
| A step past the last node of an item | It goes to the first node after the loop. It does not jump into another item | Nothing pauses, because the loop waits for items that are held. You have to let them go |

**I suggest that only the paused item waits, and the others run.** Holding them stops nothing that has already begun on a
server, and a step can then lead nowhere. The screen needs a list of what is paused and which one you follow. *Hold the
others* can be a button for later.

### For those who build on this

- **A Function without waits needs another stop point than one with waits.** The first blocks its thread, so the Function
  stays an ordinary method. The second waits without a thread, and only if there really is a pause.
- **A time limit inside the Function must stand still during a pause.** With a clock that went on, the item failed, although
  nothing was wrong with it. So every limit that Rune writes has to be known to the stop points.
- **Cancel first, then end the pauses.** Until this was fixed, a Stop in the same moment as a pause let the node after it
  run.
- **After a Stop nothing pauses any more.** Otherwise the cleanup could pause again, and the Function would not end.
- **A pause needs three ends besides *Go on*:** the client's end of the line is closed, the client has been silent for too
  long, and a longest time for a pause. Here a client says every second that it is there.
- **The Function must not belong to the client's terminal.** At first it did on Linux, and Ctrl+C ended it together with the
  client, without its cleanup. Now it is started apart from the terminal (`StartDetached` in .NET 11).
- **A client that leaves must not kill the Function.** It closes its end of the line and lets the Function clean up.
- **On Windows, a client written in Node takes the Function with it.** I tried this by hand. Node ends its child processes
  when it is killed, unless they were started with `detached`. The Function then had no cleanup at all. With `detached` it
  cleaned up. So Varia's window must not start a worker as its ordinary child process.
- **The values of a caller are known only if somebody was watching when it made the call.** If you pause later, the client
  shows the caller's node and says that its values were not kept.
- **Showing a value can run code of the project,** because a property is code. So a lazy list is not read, long text and
  lists are cut, and a property that fails is shown as such.

## Numbers

They do not decide the answer. The owner judges the cost in S0-23. All are in nanoseconds, from the Windows PC below: five
processes of each build in turn, 15 rounds in each, the middle and the worst round.

| Function | Without stop points | Not used | A pause on another Function |
| --- | --- | --- | --- |
| `add-up`, one turn of a loop that does almost nothing | 0.44, worst 0.58 | 0.51, worst 0.98 | 1.70, worst 7.19 |
| `price-line`, one row, 7.8 nodes on average | 116.03, worst 183.69 | 129.30, worst 185.98 | 136.21, worst 189.16 |
| `count-parts`, three calls, 23 nodes | 32.50, worst 47.69 | 65.79, worst 169.34 | 177.47, worst 244.43 |
| `install-package`, 5 nodes, answers there at once | 103.82, worst 152.14 | 110.62, worst 149.24 | 113.66, worst 204.90 |

- **A stop point that is not used costs 0.1 to 1.7 ns on this PC.** This is the difference of the middle rounds,
  divided by the nodes that were passed. It includes what each call of a Function sets up. An earlier run of the same
  measurement gave up to 0.25 ns for `add-up` and 1.5 ns for `price-line`.
- **For a whole Function that is 7% more time for `install-package` and 11% for `price-line`.** The two that do almost nothing
  show it more: twice the time for `count-parts`, and 17% for `add-up`, which was 71% in the earlier run. A million rows
  through `price-line` take 0.13 seconds instead of 0.12.
- **With a pause somewhere else it is 1.3 to 6.3 ns for each node.**
- **A condition that is false costs about 60 ns** each time it is asked in `price-line`, and 36 ns in `add-up`.

**Other machines gave up to 4.4 ns** for a stop point that is not used. These are from one run of the workflow on GitHub's
machines, which other work can disturb. The ranges are the lowest and highest of the four Functions. The last two columns
are for stop points that are not used. The two Functions that do almost nothing took 56% to 83% more time (`count-parts`)
and 2% to 186% more (`add-up`).

| Machine | Each stop point, not used | Each, a pause on another Function | Whole `price-line` | Whole `install-package` |
| --- | --- | --- | --- | --- |
| Windows, x64, 4 processors | 0.02 to 2.26 ns | 1.43 to 6.55 ns | 14% more | 11% more |
| Linux, x64, 4 processors | 1.66 to 4.43 ns | 3.10 to 10.99 ns | 14% more | 11% more |
| Mac, Arm64, 3 processors | 0.87 to 2.13 ns | 2.76 to 15.89 ns | 10% more | 6% more |

`update-servers` was measured once and left out. Its loop hands work to other threads, and that varied more than all its
stop points cost: the build with them even came out faster. The workflow measures again in each run, on all three systems,
and writes it in its log.

## Machine and versions

- Intel Core Ultra 9 285K, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300, .NET 11.0.0. The measurement ran under the
  machine lock, so no other heavy test ran beside it. Other programs did
- The cases also run in the workflow, on GitHub's `windows-latest`, `ubuntu-24.04` and `macos-latest`. The numbers of those
  machines are from [this run](https://github.com/CDoughty08/varia-sql-manager/actions/runs/52056514863), with .NET 11.0.1
- The keys of a real terminal were tried in Ubuntu under WSL, with .NET SDK 11.0.100
- No package besides those of [the extensions proof](../extensions/ANSWER.md), whose compile program makes a condition

## Run it again

`node prototypes/varia-system/run.mjs debug-nodes`. It needs the .NET 11 SDK.

To try it yourself, run this once after that, in this folder. Type `help` for the commands, then for example `pause
install-package/install when server.Id == "web-03"` and `start`:

```sh
dotnet client/bin/Release/net11.0/Varia.Proof.DebugNodes.Client.dll update-servers --result client/bin/outcome.json
```

`functions/` has the C#, with the stop points between `#if STOPS` and `#endif`. `with/` and `without/` build the same files
twice. `stops/` is what the stop points call, `client/` the terminal client, and `test/expected/` the written lists.

## Not tried

- C# that Rune wrote itself. S0-07 makes that, and S0-22 stops on lines of C#
- A pause on an error, a Catch lane, Parallel, *first to finish*, named exits, and stepping back
- A pause while a database transaction or a connection is open. The other side may give up during a long pause, and the
  clock of a web server or a database does not stand still
- A pause in a Function without waits, inside a loop that runs many of them at once. Each pause there keeps a thread
- A condition that never ends. Neither Stop nor the end of the client can end it, only ending the process
- Joining a Function that was started without a client. A pause that is set while it runs does work
- Masked columns. The client shows every value
- Long text, long lists and properties that fail. There is code to show them, but no test
- A client on another computer, and a computer that goes to sleep during a pause
- How the client feels to a person. In every run its commands came from a file, a test or a script, and the owner has not
  tried it. On Linux a script typed into a real terminal and pressed Ctrl+C, Ctrl+D and Ctrl+\, and closed the terminal: each
  time the Function cleaned up. On Windows and the Mac only Ctrl+C is tried, by a case that sends it as the terminal would.
  Ctrl+Z and closing the window on Windows are not

## What would change in the design

No decision changes. In [What Rune does by itself](../../../docs/platform-designer.md#what-rune-does-by-itself), "This needs
a prototype." can go. The pages leave these open, and I suggest:

- **With several items at once, only the item that reaches the pause waits.**
- **A time limit inside a Function stands still while it is paused.**
- **A pause in a Function has a time limit,** as one on a row wire has. Then the Function stops and cleans up.
- **If the client is lost, a run that you started to debug stops and cleans up.** An execution that you only attached to
  goes on.
- **After a Stop nothing pauses, also not in a cleanup lane.**
- **The process of a run does not belong to the terminal or window that debugs it,** so closing that never skips a cleanup.
