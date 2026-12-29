# Panels drawn from a description

S0-18 started this page with the panel that writes to SQL Server. S0-19 added a loop and a text file, and compares the first
panel with the one in SSIS Studio.

## Question

Can a panel that is drawn only from a description be as good as one written by hand, does it work with the keyboard, and
does it open without its extension? See [the gate of stage 0](../../../docs/platform-proposal.md#the-gate-of-stage-0)
and [forms and looks](../../../docs/platform-extensions.md#forms-and-looks).

## Answer

**Not given yet.** Whether the panel is at least as quick and clear as the one in SSIS Studio is for the owner to say. The
owner did [the three tasks](tasks/README.md) on 2026-12-28 and said *yes*, *mostly* and *yes*
([word for word](#by-hand-the-three-tasks)). *Mostly* is not a yes, so this is not a keep now. The panel was [repaired
afterwards](#repaired-after-the-tasks) and got [OK, Cancel and Apply](#ok-cancel-and-apply), and the verdict stays open until the owner has looked at it again. That has not been
done. No fair comparison of times exists yet either. What the proof shows so far:

- The three panels can be described and drawn. No code of the panel names SQL Server or a step. *For each* and *Read a text
  file* needed new kinds of controls, which any step can use.
- Every setting can be filled, undone and redone with the keyboard only, and every control has a role and a name.
- Without its extension a panel opens with all values. Only the lists, the columns, the sample and the SQL say that they
  need it.
- Nothing is written into the step before OK or Apply, and Cancel drops the rest.
- Opening a panel starts no code of the extension. Opening a list does, in a process of its own.
- The sample of a text file shows each line beside the row it gives, or beside what is wrong with it.
- The shortest way through tasks 1 and 2 takes fewer keys and clicks than in SSIS Studio, and through task 3 as many. That is a
  count, and not how a person does it for the first time.
- The list of controls in the design is not complete. See [What would change in the design](#what-would-change-in-the-design).

## Numbers

None of these decide anything. The gate has no time for this panel.

The shortest way we know through each task, in clicks + keys. Counting starts when the editor is open. A double click is two
clicks, and Shift is a key. Text is changed by clicking between two letters, never by dragging the mouse over some of them.
With dragging, some of these counts would be lower.

| Task | New panel | SSIS Studio |
| --- | --- | --- |
| 1. Pick the connection and the table, and add rows | 5 + 0 | 4 + 10 |
| 2. Map one column by hand, and keep the identity numbers | 4 + 0 | 5 + 7 |
| 3. Turn the table lock on, and change the batch size | 3 + 3 | 3 + 3 |
| Change to a merge with a key, and show its SQL | 4 + 0 | It has no merge |

Both programs were counted twice, with the same result, and again after the buttons came. Each task has one click more in the new
panel since then, for *OK*. What to know about the numbers:

- In SSIS Studio the name of the table is typed, as `Orders`. It has no list of tables there. With `dbo.Orders` it is 4 more.
- The names of the target columns are typed there too, because a new destination does not know them.
  *Refresh Metadata*, outside the editor, was not used.
- *OK* and *Apply Changes* are one of the clicks. *OK* writes the step. In SSIS Studio the package is saved with Ctrl+S after that,
  which is not counted. The merge ends with a look at its SQL, so it has no *OK*.
- One key of task 1 is there only because of a fault: each time the editor opens, it can lose the first change in a list or a
  text field. In tasks 2 and 3 a checkbox is changed first, which is not lost. Whoever begins with the text there gets
  `order_norderNo` or `50000000` and has to put it right, so the times of the owner can hold more than these counts.
  [tasks/README.md](tasks/README.md#do-them) shows each case.

A search in 5,002 tables took 235 ms in the middle of nine runs and 358 ms at the longest, from the first key to the
answer. That includes 150 ms in which the panel waits for the next key.

From a click on a switch to the new Exact SQL took 315 ms in the middle of nine clicks. Of these, 300 ms were a wait for more
changes. Now a picked value is asked for at once, which took 15 or 16 ms in the middle and 31 ms at the longest in three runs of
nine. Typing still waits 150 ms for the next key. If nobody has asked the extension for a minute, its process has to start
again, and then it took 112 to 177 ms.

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
- The panel by hand on a Mac. Only the tests ran there.
- Shutting the computer down while something is not applied. Only closing the window was tried.
- Escape in an open list of the browser, on a Mac. It is a menu of the system there. The lists of the panel were tried.
- What to do with extra incoming columns, foreign keys and triggers under Replace, and the warnings that go with them.
- Limits on memory and on what the process of an extension may reach. It is only ended when it takes more than 20
  seconds or sends more than 8 MB.
- Asking first in a project that is not trusted, or after the code of an extension changed.
- A writer of our own. The statement for Add is word for word what `SqlBulkCopy` of Microsoft.Data.SqlClient 7.1.2 sends with
  the same settings, except that `SqlBulkCopy` also writes the collation of each text column, and types in other letters.
  Replace uses the same statement, but was not run as a whole. The SQL for Merge was run and did what the panel says.
- What a table lock holds back while a load runs, and how much faster it is. Both sentences in the help are what the
  documentation says.

## What would change in the design

In [platform-extensions.md, Forms and looks](../../../docs/platform-extensions.md#forms-and-looks), **The controls Varia
offers** lacks some that the three panels need:

| Missing | Where the write panel uses it |
| --- | --- |
| One of a few choices, with a sentence for the chosen one | How to load |
| Yes or no | Keep identity, Table lock, Check constraints, Fire triggers, Keep nulls |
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
- **A target column can depend on a setting.** An identity column can be filled only with *Keep identity*. So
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
- **A column mapper also shows the other side.** Incoming columns that fill nothing have rows of their own, from which they
  can be sent to a column. The panel says above all settings what is missing, and leads there.
- **What is applied, and when.** See [OK, Cancel and Apply](#ok-cancel-and-apply).
- **A text view gets old.** Until the new text is there, the old one is marked as old.
- **Answers are not trusted.** An extension can answer with anything, so the app looks at the shape of every answer before the
  panel gets it.

Two sentences elsewhere:

- [platform-proposal.md](../../../docs/platform-proposal.md) says that a batch is only a unit of sending. It could add that 0
  means all rows in one batch. The sentence that a very large load can lock the table and grow the log is not in the panel.
- The mock calls the settings *Keep identity values*, *Lock the whole table* and *Keep empty values*. The new names stand in
  [the next section](#names).

### OK, Cancel and Apply

The design does not say how a panel ends. The owner decided it on 2026-12-28, asked whether panels should work without these
buttons: *Keep the buttons, a user should be able to cancel a change if they want. With no buttons, even if undo/redo can "fix"
it, it feels odd.*

So every panel has the three. The owner's words say no more than that. How they work is our suggestion, and is built like this:

- What you change is a draft. The step changes only with *OK* and *Apply*. The columns, the sample and the exact SQL follow the draft.
- *OK* applies and closes. *Apply* applies and stays open, and is off while nothing has changed. A setting that was changed back
  counts as not changed.
- *Cancel* closes and drops what came after the last *Apply*. It does not ask, because it says what it does.
- Closing the window asks first if something is not applied: keep editing, discard, or apply and close. Escape does the same
  if no list or menu is open.
- Undo and redo work in the draft, also back over an *Apply*. The step then changes with the next *OK* or *Apply*.
- A step with errors can be applied, because nobody has to finish it in one go. The line beside the buttons says so, with the
  number of errors. After task 1 the step still has one.
- If columns are still being read, or a button of the extension still works, *OK* and *Apply* wait for the answer. An answer
  about an earlier table counts for nothing. If the extension reports an error meanwhile, nothing is applied until you press
  again, so that closing does not hide it.
- If the step cannot be written, the panel says so and stays open. While *OK* writes it, *Cancel* and the settings are off,
  because that cannot be taken back. While *Apply* writes it, the settings stay on, and closing the panel waits for the end of it.
- A name in *Add a column* counts when you leave its field, so *OK* does not lose it.
- Without its extension a step keeps every byte until something is applied, and then every value that was not changed.

## Repaired after the tasks

The remarks of the owner led to these repairs. Each has a test that fails without it.

| What the owner met | What the panel does now |
| --- | --- |
| The column mismatch is not obvious | A column that must be filled has a red box with *Choose a column* and a sign like that of a list, and says *It must get a value*. An incoming column that is not used has a row with *Choose where it goes*. Two lines at the top name both and have a button that goes there. The keyboard does the same |
| Odd wording | [New names](#names) |
| Batch size 0 | It is allowed. The help says that all rows then go in one batch, and that the load is committed once at its end, whatever the number |
| No check constraints, triggers and keep nulls | Three switches, all on, for Add and Replace. A merge has none, and says why |
| No cancel, apply and OK buttons | It has them, as [the owner decided](#ok-cancel-and-apply) |
| A delay without feedback | The old text turns pale at once and says *Updating. This is still the old text*. Then it says *Updated*. A screen reader hears that it is updated, and before that only if it takes longer than a second. It is also [quicker](#numbers) |

One more fault came up on the way. The Exact SQL for Add and Replace showed `KEEPIDENTITY` and `ROWS_PER_BATCH`. The server
refuses the first one in `INSERT BULK`, and `SqlBulkCopy` sends neither. It keeps the numbers by naming the column. Both
words are gone.

And the caret could jump back while somebody typed in a code box. The editor takes the caret from the text that it keeps for
screen readers, when the browser reports a change there. It draws that text only with the next frame. On a busy computer the
report can come late, behind newer keys and before the frame, and then the caret went back to where it was drawn last. On
GitHub's Mac this gave a wrong text in 19 of 40 new windows. The panel now draws a newer caret before the editor hears such a
report, and the test of these keys then passed 60 of 60 times there.

### Names

The measure is what a user finds in the documentation of
[SqlBulkCopy](https://learn.microsoft.com/en-us/dotnet/api/microsoft.data.sqlclient.sqlbulkcopyoptions) and of the [OLE DB
destination](https://learn.microsoft.com/en-us/sql/integration-services/data-flow/ole-db-destination). Every label of the
panel:

| Before | Now | Why |
| --- | --- | --- |
| Lock the whole table | Table lock | Both |
| Identity column, with two choices | Keep identity, yes or no | Both |
| Column mapping | Column mappings | `ColumnMappings` in SqlBulkCopy. The OLE DB destination has a page *Mappings* |
| not there | Check constraints, Keep nulls | Both |
| not there | Fire triggers | `FireTriggers` in SqlBulkCopy, and `FIRE_TRIGGERS` in the property FastLoadOptions |
| Batch size | the same | `BatchSize` in SqlBulkCopy. *Rows per batch* in the OLE DB destination is a hint for the server and something else |
| Connection, Table | the same | The OLE DB destination says *OLE DB connection manager* and *Name of the table or the view*, and SqlBulkCopy says *DestinationTableName*. Views cannot be picked here |
| How to load, Key columns | the same | Neither has a merge, a replace or a key |
| Exact SQL | the same | Neither has it |

*Column*, *Type* and *Filled by* stand above every column mapper, whatever the step, and stay.

### Every option of the two

| Option | In the panel |
| --- | --- |
| Keep identity, Keep nulls, Table lock, Check constraints, Fire triggers | Yes |
| `BatchSize`, Maximum insert commit size | Batch size. It never commits by itself, because a Data Flow commits once |
| Rows per batch (`ROWS_PER_BATCH`), `KILOBYTES_PER_BATCH` | No. They only tell the server how much to expect, and `SqlBulkCopy` cannot send them |
| `ORDER` (`ColumnOrderHints` in SqlBulkCopy) | No. The rows must really arrive in that order, and nothing in this panel can know it. It can help a table with a clustered index, so it is worth a look when the writer is built |
| `UseInternalTransaction` | No. It commits each batch by itself, which the design rules out |
| `AllowEncryptedValueModifications` | No. It writes encrypted values without looking at them, and the driver warns that this can damage the data |
| `CacheMetadata` | No. It saves a question between two loads of one table, and is a matter of the writer |
| `Default` | It is the name for none of the others |
| `BulkCopyTimeout`, `EnableStreaming`, `NotifyAfter` | No. They are properties and no options. A time limit belongs to every step, and the other two to the writer |

What each setting does was tried in a scratch database, and `test/live.mjs` does it again with the real `SqlBulkCopy`:

| Setting | Off | On |
| --- | --- | --- |
| Check constraints | A row that breaks a CHECK goes in, and the server no longer trusts the constraint. UNIQUE and NOT NULL still hold | The row is refused |
| Fire triggers | The INSERT trigger does not run | It runs once for each batch. Five rows with batch size 2 ran it for 2, 2 and 1 rows, and with 0 once for all 5 |
| Keep nulls | A null becomes the default of the column | It stays null |
| Keep identity | The table numbers the rows | The incoming numbers are kept |

FOREIGN KEY was not tried by itself. A merge checked the constraint, fired the trigger and kept the nulls, without any
word for it. `MERGE` has no word that switches one of them off for rows like these.

## By hand: the count in SSIS Studio

Done on the computer above, with the app and the Release backend built by `npm run build:smoke`:
`node prototypes/varia-system/run.mjs panel --by-hand` with `VARIA_TEST_SQL_SERVER` set. Passed, and the numbers are in the
table [above](#numbers). It looks at the saved package, so all three tasks ended as asked. A second case gives a box another
name and finds it again, because whoever starts typing in that editor renames the box.

## By hand: the three tasks

Done by the owner on 2026-12-28, with the panel as it was before the repairs. The remarks and verdicts are the owner's own
words, unchanged.

| Task | New panel | SSIS Studio | Remarks on the new panel | Remarks on SSIS Studio | At least as quick and clear? |
| --- | --- | --- | --- | --- | --- |
| 1. Pick and add | 20 s | 1 s (not saved, or did not end as asked) | none | none | yes |
| 2. Map and identity | 37 s (not saved, or did not end as asked) | 17 s (not saved, or did not end as asked) | You can't set batch size 0 for single commit mode, there are no cancel/apply/ok action buttons on the form. The column mismatch is not obvious you can click it to choose a column | first key pressed in a text field seems to be ignored | mostly, some of the wording is odd "Lock the table" instead of "Table Lock" which matches the documentation a user would find for the driver |
| 3. Change a finished step | 9 s | 1 s (not saved, or did not end as asked) | There is a slight non-obvious delay when an option is changed and the exact sql update with little/no feedback | none | yes |

Merge and its SQL, in the new panel alone: There are no options to toggle check constrainsts, triggers, keep nulls, etc

**These are not times to compare.** What the saved files show:

- In the package of SSIS Studio, the boxes of tasks 1 and 3 were never changed. So the two 1 s are no times for these tasks.
- In task 2 neither program ended as asked, so 37 s and 17 s are no times for it either. In the new panel, *OrderNo* was
  never mapped. *Keep* was chosen for the identity column, the table lock was on and the batch size was 0. In SSIS Studio
  the target column was still `order_no`, and *Keep identity* was off.
- Only tasks 1 and 3 in the new panel ended as asked, and there is nothing to compare them with.

`try.mjs` now says after each task what is still missing, asks when a task took less than two seconds, and opens a window again that
was closed too early. The time stands still until SSIS Studio has started again. It was rehearsed with its real windows and a
script that answered. Nobody did the tasks in it.

## By hand: the verdict of the owner

**Still open.** On 2026-12-28 the owner said *yes* for tasks 1 and 3 and *mostly* for task 2, in the last column above. It is
a keep only with a yes for all three. The owner's second look, at the repaired panel, is **not done yet**. Until then this
proof has no answer. `node prototypes/varia-system/panel/tasks/try.mjs` does all of it again, and with a `2` behind it only
task 2.
