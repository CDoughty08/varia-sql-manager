# The three tasks

They compare the new panel for writing to SQL Server with the editor of *OLE DB Destination* in SSIS Studio.

| Task | What to do |
| --- | --- |
| 1 | From an empty step, pick the connection `warehouse` and the table `dbo.Orders`, and add the rows. Columns with the same name go together |
| 2 | Fill the column `OrderNo` from the incoming column `order_no`. Keep the incoming numbers in the identity column `OrderId` |
| 3 | Turn the table lock on, and change the batch size from 5000 to 20000 |

Each task starts where the one before it ended, in both programs, also if you did it in another way. After the three,
you change the step to a merge with a key and look at its SQL, in the new panel alone.

## Do them

On Windows, with Node.js 24, the .NET 11 SDK and a SQL Server on the same computer that you can sign in to with Windows.
In the folder of the repository:

```sh
node prototypes/varia-system/panel/tasks/try.mjs
```

It builds both programs, makes a scratch database with the test table, and opens SSIS Studio with a package made for this.
That is the app of this repository with a profile folder of its own, so your own Varia and its settings are not touched.
Then it says what to do, one task after the other:

1. Press Enter in the terminal when you start a task, and when you are done. It takes the time in between. If that was less
   than two seconds, it asks whether the task is really done.
2. In the new panel, end each task with **OK**, as you end it with **Apply Changes** in SSIS Studio. Nothing counts before that.
3. In SSIS Studio, press Ctrl+S when it asks for it. That is after the time.
4. It says at once whether the task ended as asked, and otherwise what is still missing. Press Enter to go on with the task,
   and the time goes on too. A window that you closed opens again, and for SSIS Studio the time waits
   until you see the boxes. Or write `leave`.
5. Write a remark, or just press Enter. After both programs it asks whether the new panel was at least as quick and clear.

To do only some of them, write their numbers. `merge` is the last part, with the new panel alone:

```sh
node prototypes/varia-system/panel/tasks/try.mjs 2 merge
```

Everything you did is written at once into `artifacts/varia-panel/tasks-result.md`, also if you stop halfway. If you start
again, the next number is added to the name, and the earlier file stays. The table belongs in [ANSWER.md](../ANSWER.md), under
the headings *By hand* of the owner. The scratch database is dropped at the end, and also after Ctrl+C.

Set `VARIA_TEST_SQL_SERVER` for another server than `localhost`.

**Known fault in SSIS Studio:** each time an editor opens, it can lose the first change you make in a list or a text field.
Look at what stands there after your first change, and put it right. It happens only once for each opening, and not if a
checkbox was the first thing you changed.

| First change | What you see |
| --- | --- |
| Pick a connection | The list jumps back, so pick it again |
| Type `Orders` as the table | `rders` |
| Double-click `order_no` and type `OrderNo` | `order_norderNo` |
| Double-click `5000` and type `20000` | `50000000` |

## What happens in the scratch database

[make-table.sql](make-table.sql) makes the test table, and [drop-table.sql](drop-table.sql) takes it away. Both refuse to run
in a database that is not a scratch database. The three tasks change only the step and the package. They load no rows.

## Count the keys and clicks

```sh
VARIA_TEST_SQL_SERVER=localhost node prototypes/varia-system/panel/tasks/count.mjs panel
npm run build:smoke
VARIA_TEST_SQL_SERVER=localhost node prototypes/varia-system/panel/tasks/count.mjs studio
```

Each does the tasks in the shortest way we know without dragging the mouse, twice, and fails if the second count is another one or if a task does not
end as asked. Counting starts when the editor is open, and the click on *OK* or *Apply Changes* counts.
