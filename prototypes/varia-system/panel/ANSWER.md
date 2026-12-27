# Panels drawn from a description

S0-18 started this page with the panel that writes to SQL Server. S0-19 added a loop and a text file, and compares the first
panel with the one in SSIS Studio.

## Question

Can a panel that is drawn only from a description be as good as one written by hand, does it work with the keyboard, and
does it open without its extension? See [the gate of stage 0](../../../docs/platform-proposal.md#the-gate-of-stage-0)
and [forms and looks](../../../docs/platform-extensions.md#forms-and-looks).

## Answer

**Not given yet.** Whether the panel is at least as quick and clear as the one in SSIS Studio is for the owner to say, after
[the three tasks](tasks/README.md). That has not been done. What the proof shows so far:

- The three panels can be described and drawn. No code of the panel names SQL Server or a step. *For each* and *Read a text
  file* needed new kinds of controls, which any step can use.
- Every setting can be filled, undone and redone with the keyboard only, and every control has a role and a name.
- Without its extension a panel opens with all values. Only the lists, the columns, the sample and the SQL say that they
  need it.
- Opening a panel starts no code of the extension. Opening a list does, in a process of its own.
- The sample of a text file shows each line beside the row it gives, or beside what is wrong with it.
- The shortest way through each task takes fewer keys and clicks than in SSIS Studio.
- The list of controls in the design is not complete. See [What would change in the design](#what-would-change-in-the-design).

## Numbers

None of these decide anything. The gate has no time for this panel.

The shortest way we know through each task, in clicks + keys. Counting starts when the editor is open. A double click is two
clicks, and Shift is a key. Text is changed by clicking between two letters, never by dragging the mouse over some of them.
With dragging, some of these counts would be lower.

| Task | New panel | SSIS Studio |
| --- | --- | --- |
| 1. Pick the connection and the table, and add rows | 4 + 0 | 4 + 10 |
| 2. Map one column by hand, and keep the identity numbers | 3 + 0 | 5 + 7 |
| 3. Turn the table lock on, and change the batch size | 2 + 3 | 3 + 3 |
| Change to a merge with a key, and show its SQL | 4 + 0 | It has no merge |

Both programs were counted twice, with the same result. What to know about the numbers:

- In SSIS Studio the name of the table is typed, as `Orders`. It has no list of tables there. With `dbo.Orders` it is 4 more.
- The names of the target columns are typed there too, because a new destination does not know them.
  *Refresh Metadata*, outside the editor, was not used.
- *Apply Changes* is one of the clicks. Saving the package with Ctrl+S is not counted. The new panel saves by itself.
- One key of task 1 is there only because of a fault: each time the editor opens, it can lose the first change in a list or a
  text field. In tasks 2 and 3 a checkbox is changed first, which is not lost. Whoever begins with the text there gets
  `order_norderNo` or `50000000` and has to put it right, so the times of the owner can hold more than these counts.
  [tasks/README.md](tasks/README.md#do-them) shows each case.

A search in 5,002 tables took 235 ms in the middle of nine runs and 358 ms at the longest, from the first key to the
answer. That includes 150 ms in which the panel waits for the next key.

## Machine and versions

- Intel Core Ultra 9 285K, 64 GB memory, Windows 11 Pro build 26300, with SQL Server 2025 Developer on the same computer
- In the workflow: GitHub's `windows-latest`, `ubuntu-24.04` and `macos-latest`, with SQL Server 2022 in a container
- Node.js 24, .NET SDK 11.0.100, Electron 45.3.2, Monaco 0.58.0, React 19.3.1, Microsoft.Data.SqlClient 7.1.2

## Run it again

`node prototypes/varia-system/run.mjs panel` for the tests. [README.md](README.md) says how to open the panel and how to
run the tests with your own SQL Server.

## Not tried

- A real screen reader. The roles and names were read from what Chromium hands to one.
- *Show values for*, the Values list and where a value comes from. A variable shows one made-up value.
- Checking C#. The box takes any text and shows no error.
- The *Check* methods, a tree, fields made from an answer, and a *part*.
- Finding the lines after the last row in a file that is longer than the sample. The sample then says that they are no rows
  unless rows follow.
- Reading a whole text file, guessing the types from it, columns of a fixed width, and more than three encodings. The sample
  reads the first 200 lines, or 1 MB, and the button gives every new column the type text.
- The loop as it stands in a graph. Nothing runs, and a name used in the steps inside is not followed.
- A mapping with C# in one column. All of the mapping can be a variable or C#, not a single row of it.
- Views, and tables in another database than that of the connection. Such a name is refused.
- What to do with extra incoming columns, foreign keys and triggers under Replace, and the warnings that go with them.
- Limits on memory and on what the process of an extension may reach. It is only ended when it takes more than 20
  seconds or sends more than 8 MB.
- Asking first in a project that is not trusted, or after the code of an extension changed.
- Whether the SQL for Add and Replace is what the writer will send. `INSERT BULK` cannot be run as text, and no writer exists
  yet. The SQL for Merge was run and did what the panel says.

## What would change in the design

In [platform-extensions.md, Forms and looks](../../../docs/platform-extensions.md#forms-and-looks), **The controls Varia
offers** lacks some that the three panels need:

| Missing | Where the write panel uses it |
| --- | --- |
| One of a few choices, with a sentence for the chosen one | How to load, identity column |
| Yes or no | Lock the whole table |
| A connection of the project. The list comes from Varia and not from the extension, and only one kind fits | Connection |
| Some of the columns, in an order. The design has *a column* and a *column list*, which is a grid that describes columns | Key columns |
| A setting without a fixed value, only a variable or C#. It may also be C# alone, which runs for each item | Loop over and Key, in *For each* |
| The name of a new variable. It has to be free, and a name that C# takes | Call each one, in *For each* |
| A number or a time that may stay empty, with a word for what then holds | Failures allowed and Time limit for one, in *For each* |

*Plain fields* may be meant to hold *yes or no*, and a number with a range (batch size). The list does not say so.

The same section would also have to say:

- **What else is data.** The example cannot say these: a setting that must be filled only while it is shown (the key), a
  chosen column that must also be filled in the mapping, the range of a number, a sentence for each choice, and which
  settings the columns depend on.
- **A target column can depend on a setting.** An identity column can be filled only with *Keep the incoming numbers*. So
  *Describe* gives a column with a condition, and the panel needs no code to follow the choice.
- **Default values.** An attribute cannot hold a duration, so its default is written as text, such as `"5 min"`.
- **When *Describe* runs.** "You connect or refresh" became: a setting that the columns depend on gets a new value by hand,
  or you press Refresh. It never runs because a panel opened, because a field was passed with Tab, or after an undo.
- **Letter case.** A column name typed before the columns are read may be spelled in another way than in the table. The panel
  takes it as the same column, unless the table has both.
- **When *Choices* runs.** Typing in a picker searches, so it starts the extension too, also if you only want to type the
  value.
- **What a column list offers.** The extension names the types, and which of them need to say how a value is written, such as
  `dd.MM.yyyy` for a date. The panel then checks each column without code of the step.
- **When a *Sample* runs.** After a setting got a new value by hand, or when you press Refresh. Never because the panel opened,
  and not after an undo: the earlier sample comes back, or the panel says that the lines were read with other settings.
- **What a *Button* changes.** Its own setting, as one change that one undo takes back. If somebody changed a setting while
  it worked, nothing is written. Reading the names from a file must keep the types that were settled before.
- **Answers are not trusted.** An extension can answer with anything, so the app looks at the shape of every answer before the
  panel gets it.

## By hand: the count in SSIS Studio

Done on the computer above, with the app and the Release backend built by `npm run build:smoke`:
`node prototypes/varia-system/run.mjs panel --by-hand` with `VARIA_TEST_SQL_SERVER` set. Passed, and the numbers are in the
table [above](#numbers). It looks at the saved package, so all three tasks ended as asked.

## By hand: the three tasks

**Not done yet.** Only the owner can do them: `node prototypes/varia-system/panel/tasks/try.mjs`, as
[tasks/README.md](tasks/README.md) says. The table that it prints goes here.

| Task | New panel | SSIS Studio | Remarks on the new panel | Remarks on SSIS Studio | At least as quick and clear? |
| --- | --- | --- | --- | --- | --- |
| 1. Pick and add | not done | not done | not done | not done | not done |
| 2. Map and identity | not done | not done | not done | not done | not done |
| 3. Change a finished step | not done | not done | not done | not done | not done |

Merge and its SQL, in the new panel alone: not done.

## By hand: the verdict of the owner

**Not done yet.** Nobody but the owner says whether the new panel is at least as quick and clear, for each task in the last
column above. It is a keep only with a yes for all three. Until then this proof has no answer.
