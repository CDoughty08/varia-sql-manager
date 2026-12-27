# Attach your own editor

These steps attach Visual Studio, VS Code or Rider to a process that runs C# which Varia's compile program compiled and
loaded. [ANSWER.md](ANSWER.md#by-hand-attach-your-own-editor) says whether a person has done them.

## Prepare

You need Node.js 24, the .NET 11 SDK, and one of the editors. In a terminal, in the folder of the repository:

```sh
node prototypes/varia-system/debug-lines/open.mjs
```

It prints a **process number** and the path of the source, `Order.cs`. From then on it runs that code every three seconds and
prints `version 1: 7 pencil: 4200`. Leave the terminal open. The process ends when you type `q` and Enter there.

## Attach

**Visual Studio**

1. Open the printed `Order.cs` with **File > Open > File**.
2. Choose **Debug > Attach to Process** (Ctrl+Alt+P).
3. Type the process number into the filter, select `dotnet.exe`, and choose **Attach**. *Attach to* stays on *Automatic*, or
   select *Managed (.NET Core, .NET 5+)*.

**VS Code**, with Microsoft's extension *C#*

1. Open the folder that holds the printed `Order.cs` with **File > Open Folder**. It has a `launch.json` with the process
   number in it.
2. Open `Order.cs`, then press F5 for *Attach to the proof*.

**Rider**

1. Open the printed `Order.cs`.
2. Choose **Run > Attach to Process**, type the process number, and select `dotnet`.

## What to look for

| Do | You should see |
| --- | --- |
| Set a breakpoint on the line that ends with `// stop: after the wait` | Within three seconds the editor stops there |
| Look at the local variables | `product` is `"pencil"`, `count` is 7 and `price` is 4200 |
| Look at the call stack | `Order.RunAsync` is at the top |
| Remove that breakpoint, set one on the line with `// stop: before the wait`, go on, and step into (F11) when it stops | You are in `Prices.cs`, and `Order.RunAsync` is below it in the call stack |
| Remove all breakpoints and go on | The terminal prints results again |
| In `Order.cs`, add the line `int discount = 5;` above the one with `// stop: after the wait`. Write `{price - discount}` in place of `{price}`. Save, and press Enter in the terminal | The terminal prints `version 2: 7 pencil: 4195` |
| Set a breakpoint on the line with `// stop: after the wait` again | It stops at that line of the changed file, and `discount` is 5 |
| Detach with **Debug > Detach All**, or the disconnect button | The terminal goes on printing |

Write down the editor and its version, the system, and which of these differed.

If a breakpoint stays hollow, look in the editor's list of modules for `Order.dll`. It should say that its symbols are loaded.
