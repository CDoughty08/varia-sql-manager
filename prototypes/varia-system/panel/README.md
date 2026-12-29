# A panel from a description

It draws panels from data that was read out of a compiled extension: one that writes to SQL Server, a loop, and one that
reads a text file. [ANSWER.md](ANSWER.md) says what it found, and [tasks/](tasks/README.md) has the three tasks that compare
it with SSIS Studio.

## Open it

On Windows, with Node.js 24, the .NET 11 SDK and a SQL Server on the same computer, from the folder of the repository:

```sh
node prototypes/varia-system/panel/open.mjs --scratch --new
```

It installs the Node packages if they are missing, builds, makes a scratch database with two tables, and opens the
panel with an empty step. When you close the window or press Ctrl+C, it drops the database. The connection is called `warehouse`.

| Option | What it does |
| --- | --- |
| `--server <name>` | Another server than `localhost` |
| `--database <name>` | A database of your own instead of `--scratch`. It is only read |
| without `--new` | Goes on with the step as you last applied it |
| `--step loop` | *For each*. It needs no `--scratch` |
| `--step file` | *Read a text file*. The connection is called `landing`. Its files are in `artifacts/varia-panel/project-file/files`, and you can add your own |
| `--step labels` | The made-up step, in the same panel |
| `--without` | Leaves the compiled extension out |

One step can be open in one window at a time. It signs in with Windows, or with `VARIA_TEST_SQL_USER` and `VARIA_TEST_SQL_PASSWORD`.

## Keys

| Key | What it does |
| --- | --- |
| Tab | To the next control, also out of a code box |
| Down | Opens a list. Enter picks, Escape closes. You can always type the value |
| Up and Down in the column mappings | Another row. Enter opens the list of what can fill it, Delete leaves it empty. The incoming columns that are not used come last, and Enter lists where they can go |
| Enter on *Go to* at the top | To the first thing that is missing or wrong, or to the first incoming column that is not used |
| The arrow keys in a list of columns | Another cell. Enter changes it, Delete takes the column away |
| Enter on the small button at the end of a row | Fixed, Variable or C# |
| Ctrl+Z, Ctrl+Y | Undo and redo, for the whole panel, also back over an Apply |
| Escape | Closes an open list or menu. Otherwise it is *Cancel*, and asks first if something is not applied |

Nothing is written before **OK** or **Apply**. *OK* applies and closes, *Apply* applies and stays open, and *Cancel* closes and drops
what is not applied. Closing the window asks first. The columns, the sample and the exact SQL already follow what you change.

## What is where

| Folder | What it holds |
| --- | --- |
| `sdk/` | The attributes, and the types that the methods of an extension use |
| `extensions/` | The step that writes to SQL Server, the loop, the text file, a made-up one, and two for the tests: one leaves a file when its code runs, one answers nonsense |
| `reader/` | Turns a compiled extension into a description without loading it |
| `host/` | The process that runs the code of one extension |
| `app/` | The window and the panel. `app/description.ts` is the format of the description |
| `samples/` | The text files of the connection `landing`. `broken.csv` has a mistake in seven of its lines |
| `tasks/` | The three tasks, the test table and the counting |
| `scratch/`, `test/` | The scratch database and the tests. `test/WriteToSqlServer.json` is a whole description |

`node prototypes/varia-system/run.mjs panel` runs the tests. Those with a database need Docker on Linux, or:

```sh
VARIA_TEST_SQL_SERVER=localhost node prototypes/varia-system/panel/test/live.mjs
```

That makes a scratch database with 5,002 tables on that server and drops it at the end.
