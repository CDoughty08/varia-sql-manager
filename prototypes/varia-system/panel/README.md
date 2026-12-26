# A panel from a description

The proof of S0-18. It draws the panel for writing to SQL Server from data that was read out of a compiled extension.
[ANSWER.md](ANSWER.md) says what it found.

## Open it

On Windows, with Node.js 24, the .NET 11 SDK and a SQL Server on the same computer, from the folder of the repository:

```sh
node prototypes/varia-system/panel/open.mjs --scratch --new
```

It installs the Node packages if they are missing, builds, makes a scratch database with three tables, and opens the
panel with an empty step. When you close the window, it drops the database. The connection is called `warehouse`.

| Option | What it does |
| --- | --- |
| `--server <name>` | Another server than `localhost` |
| `--database <name>` | A database of your own instead of `--scratch`. It is only read |
| without `--new` | Goes on with the step as you left it |
| `--step labels` | The made-up step, in the same panel |
| `--without` | Leaves the compiled extension out |

It signs in with Windows, or with `VARIA_TEST_SQL_USER` and `VARIA_TEST_SQL_PASSWORD`.

## Keys

| Key | What it does |
| --- | --- |
| Tab | To the next control, also out of a code box |
| Down | Opens a list. Enter picks, Escape closes. You can always type the value |
| Up and Down in the column mapping | Another row. Enter changes what fills it, Delete leaves it empty |
| Enter on the small button at the end of a row | Fixed, Variable or C# |
| Ctrl+Z, Ctrl+Y | Undo and redo, for the whole panel |

## What is where

| Folder | What it holds |
| --- | --- |
| `sdk/` | The attributes, and the types that the methods of an extension use |
| `extensions/` | The step that writes to SQL Server, a made-up one, and one that leaves a file when its code runs |
| `reader/` | Turns a compiled extension into a description without loading it |
| `host/` | The process that runs the code of one extension |
| `app/` | The window and the panel. `app/description.ts` is the format of the description |
| `scratch/`, `test/` | The scratch database and the tests. `test/WriteToSqlServer.json` is a whole description |

`node prototypes/varia-system/run.mjs panel` runs the tests. Those with a database need Docker on Linux, or:

```sh
VARIA_TEST_SQL_SERVER=localhost node prototypes/varia-system/panel/test/live.mjs
```

That makes a scratch database with 5,002 tables on that server and drops it at the end.
