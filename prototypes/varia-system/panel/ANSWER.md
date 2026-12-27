# The SQL Server write panel, drawn from a description

S0-18 started this page. S0-19 adds two more panels and the owner's three tasks, and only then gives the answer.

## Question

Can a panel that is drawn only from a description be as good as one written by hand, does it work with the keyboard, and
does it open without its extension? See [the gate of stage 0](../../../docs/platform-proposal.md#the-gate-of-stage-0)
and [forms and looks](../../../docs/platform-extensions.md#forms-and-looks).

## Answer

**Not given yet.** Whether the panel is at least as quick and clear as the one in SSIS Studio is for the owner to say, in
S0-19. What S0-18 shows so far:

- The write panel can be described and drawn. No code of the panel names SQL Server or the step, and a made-up step with
  other settings works in the same code.
- Every setting can be filled, undone and redone with the keyboard only, and every control has a role and a name.
- Without its extension the panel opens with all values. Only the lists, the columns and the SQL say that they need it.
- Opening a panel starts no code of the extension. Opening a list does, in a process of its own.
- The list of controls in the design is not complete. See [What would change in the design](#what-would-change-in-the-design).

## Numbers

None of these decide anything. The gate has no time for this panel.

- A search in 5,002 tables took 235 ms in the middle of nine runs and 358 ms at the longest, from the first key to the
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
- The *Check*, *Button* and *Sample* methods, a sample view, a tree, fields made from an answer, and a *part*.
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
offers** lacks four that the write panel needs:

| Missing | Where the write panel uses it |
| --- | --- |
| One of a few choices, with a sentence for the chosen one | How to load, identity column |
| Yes or no | Lock the whole table |
| A connection of the project. The list comes from Varia and not from the extension, and only one kind fits | Connection |
| Some of the columns, in an order. The design has *a column* and a *column list*, which is a grid that describes columns | Key columns |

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
