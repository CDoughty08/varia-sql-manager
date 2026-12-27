# Extensions: compile and load

Two small projects that other proofs use by reference, and a test. [ANSWER.md](ANSWER.md) has the result.

| Folder | What it is |
| --- | --- |
| `compile/` | A program that compiles C# into one extension and ends. It brings the reference files and generators of .NET |
| `load/` | A library that starts that program, fetches packages, and loads extensions apart from each other |
| `test/` | The proof itself, with its sample extensions. Do not use it from another folder |

## Use it from another proof

1. Write `"uses": ["extensions"]` in your `proof.json`. Then your proof also runs when this folder changes.
2. Refer to `load/`. That also builds `compile/`:

   ```xml
   <ProjectReference Include="../extensions/load/Load.csproj" />
   ```

3. Put the types that your program and its extensions share, such as an interface, into a project of their own.
4. Compile and load:

```csharp
using Varia.Proof.Extensions;

string packages = await Packages.RestoreAsync(Path.Combine(work, "packages"), [("Microsoft.Data.SqlClient", "7.1.2")]);
CompileResult made = await Compiler.CompileAsync(new CompileRequest
{
    Name = "Connector",
    Sources = [Path.Combine(source, "Connector.cs")],
    Output = Path.Combine(work, "connector-1"),
    Packages = packages,
    Shared = [typeof(IStep).Assembly.Location]
});
if (!made.Succeeded) throw new InvalidOperationException(string.Join(Environment.NewLine, made.Errors));
Extension connector = Extension.Load(Path.Combine(work, "connector-1"), shared: [typeof(IStep).Assembly]);
var step = (IStep)Activator.CreateInstance(connector.Assembly.GetType("MyConnector")!)!;
```

An extension that builds on it names its folder in `BuildsOn` of the request, and the loaded object in `buildsOn` of
`Extension.Load`. It then needs no package of its own to use the libraries of `Connector`, native ones
included. Only what a package of `Connector` needs just for running is not visible: name that package yourself, and you get
your own copy. If your own package has a native library too, your code gets yours.

## Good to know

- **Output:** a new or empty folder for each compile. It is complete once `extension.json` is in it. The files have native
  parts for every system.
- **Source:** C# 14, the newest that this compiler package knows. There are no implicit `using` lines. Nullable is on, and
  unsafe code is allowed.
- **Debugger:** `Debug = true` compiles without optimization. The `.pdb` file with the paths of the sources is always
  beside the `.dll`, and both are loaded from the disk.
- **Speed:** without `Debug`, code is optimized. `canUnload: false` loads it as code that stays until the process ends. Use
  that to compare its speed with built-in code.
- **Keep the `Extension`** as long as its code may run. An object of the extension is not enough: without the `Extension` it
  fails as soon as it needs a library for the first time. .NET frees the memory some time after nothing uses either any
  more. On Windows the files are in use until then.
- **To change an extension,** compile it into another folder and load that. The old one goes on beside it. What builds on
  the old one keeps it until you compile and load that again too.
- **One library, one extension:** if two extensions bring the same library, a third can build on both but not use that
  library, and its compile says so. Put the library into an extension of its own that all three build on. The same goes for a library
  that your program shares and an extension brings: name it in `Shared` of that extension too.
- **What the loader uses:** only the extensions and shared libraries that the compile was told of.
- **Errors:** a mistake in the source, a crash and the time limit all come back as `Errors`. `Died` is true for the last
  two. The limit is two minutes if you give none.
- **Packages:** `RestoreAsync` is the only part that needs the .NET SDK. Give it a folder outside the repository.
