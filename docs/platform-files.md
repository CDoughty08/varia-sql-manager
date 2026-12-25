# Files and programs

Part of the [platform proposal](platform-proposal.md). Status: the aim is text files that beat SSIS in every way, typed
lists for loops, and SFTP, FTP and SSIS packages early. How they work here is my proposal. Nothing is built.

## Text files

| What annoys people in SSIS | In Rune |
| --- | --- |
| Many files at once [must share one format](https://learn.microsoft.com/en-us/sql/integration-services/connection-manager/multiple-flat-files-connection-manager) | Columns are matched by header name, per file |
| Text columns are [50 wide until changed](https://learn.microsoft.com/en-us/sql/integration-services/connection-manager/flat-file-connection-manager), and longer values fail | Lengths come from the data. Text is never cut silently |
| Types are suggested from [a sample of rows](https://learn.microsoft.com/en-us/sql/integration-services/connection-manager/file-connection-manager#suggest-column-types-dialog-box-ui-reference) | Types come from the whole file, with evidence |
| Bad quoting [stops the source, and the error output cannot catch it](https://learn.microsoft.com/en-us/answers/questions/2281730/ssis-package-row-delimiter-failure) | One error row. Reading goes on at the line after the one where that row began. Line ends inside quotes are allowed, unless you turn that off |
| Before 2012 a short row [swallowed the next one](https://learn.microsoft.com/en-us/archive/blogs/dataaccesstechnologies/flat-file-source-cannot-handle-file-with-uneven-number-of-columns-in-each-row) | A wrong number of columns is an error row, or you choose to fill with null or drop the extra |
| Nulls [become empty text or zero](https://learn.microsoft.com/en-us/sql/integration-services/data-flow/flat-file-source) unless you tick a box | `,,` is null and `,"",` is empty text, unless you change it |
| You set the code page, and UTF-8 is [written without a byte order mark](https://learn.microsoft.com/en-us/archive/blogs/jay_akhawri/missing-byte-order-mark-in-flat-file-generated-with-flat-file-connection-manager-in-ssis) | The mark is recognised when reading and a choice when writing. Bytes that do not fit the encoding give an error row, never a `?` |
| One row delimiter, and rows are skipped only at the top | CRLF, LF and CR may be mixed. Footer lines are found by a pattern, only after the last row, and leave through their own port |
| One locale for the file | Decimal mark and date format are set on the source or column. The machine's settings are never used. A thousands mark is an error row unless you set one, because .NET would read `118204,50` as 11820450 (tested). So are too many decimals, unless you choose to round |
| An error row has [an error number and a column id](https://learn.microsoft.com/en-us/sql/integration-services/data-flow/error-handling-in-data) | It has file, line number, column name, reason and raw text |

```kdl
step prices tool=file.read id=sf2k9 {
  connection partner-drop
  path "out/prices-*.csv.gz"
  format delimited separator=";" quote="\"" encoding=utf-8 header=1 decimal-mark=","
  other-lines trailer starts-with="TRAILER"
  schema lax
  column Sku type="nvarchar(20)"
  column Price type="decimal(9,2)"
  column ValidFrom type=date format="dd.MM.yyyy"
}
```

Fixed width uses `format fixed`, and each column has `at=1 width=10`, in characters or bytes.

**Guessing types.** Pick a file, and Rune reads all of it, up to 1 GB. It reads on in a larger one until you press Stop.
The screen then says *first 2,000,000 rows only*. Each guess shows why:

- **Price**: `decimal(9,2)`. All 48,210 rows fit. Longest: `118204,50`, line 9,412.
- **Sku**: text. Most look like whole numbers, but line 31,877 has `12A`, and 640 start with a zero.
- **ValidFrom**: 03.04.2026 could be March or April. No row settles it, so you choose.

What you accept is written in the graph. A run never guesses.

**One preview** shows raw lines beside typed rows, with errors in red, and updates as you change a setting. You can jump
to a line or the next error. For fixed width, drag the column edges.

**When a file has other columns,** the source's [schema setting](platform-rows.md#schemas) decides, for each file: strict,
lax or programmatic. For a file, your programmatic code also gets the file name and the first rows.

**Many files** go through one source, several at a time. If no file matches, the source fails, unless you tick *no file is
fine*. The **List** step gives an empty list instead, and a loop over it does nothing. File name and line number are
available as columns. If each file should succeed or fail alone, use For each.

**Moving the files afterwards.** The list of files is saved when the source starts, and is one of its results. A later
step that moves the files must use that list, not the pattern. Otherwise a file that arrived meanwhile is moved without
being loaded. Move, Delete and a source that reads a file from a List or a file event also compare its size and modified
time with that list or event. If they changed, it is a newer file. Move and Delete leave it there with a warning. The
source fails and says so, because the newer file has a start of its own or is found by the next List, and would be loaded
twice. If you need every version of a file, let each arrive under its own name. A file that changes while it is read fails
its source.

**A gzip file that was cut short fails its source.** By default .NET reads the part that is there and gives no error, so
Rune turns on its switch `System.IO.Compression.UseStrictValidation` (both tested).

**Speed.** One thread finds where rows start and the others parse, inside one large file too. A gzip file is unpacked on
one core. I expect to write our own reader, because [Sep](https://github.com/nietras/Sep) accepts bad quoting
without an error and DuckDB reads only [three encodings](https://duckdb.org/docs/2.0/data/csv/overview.html) without an
add-on.

**Writing** goes [under a temporary name, then renames](platform-recovery.md#files). You choose header, separator, line
ending, encoding, null text, formats, and quotes *when needed* or *always*. A character that the encoding cannot hold
makes the row a bad row, because .NET would write `?` or a similar letter without an error (tested). The path may use a
column, giving one file per country, for example.

**Other formats.** A *store* gives bytes, and a *format* turns them into rows. Any format works on any store, with the
same preview and error rows:

- **JSON, JSON lines and XML:** you pick fields by path, and lists inside a record become [rows of their
  own](platform-web.md#from-nested-to-rows). Types are guessed the same way.
- **Parquet:** the file states its types. It must be read from any position, or copied to the worker first.
  [Parquet.Net](https://www.nuget.org/packages/Parquet.Net) (MIT) or DuckDB can read it.
- **Excel:** an extension, for later. You also pick a sheet or range, and errors name the cell.
  [ExcelDataReader](https://www.nuget.org/packages/ExcelDataReader) (MIT) reads `.xls`, `.xlsx` and `.xlsb`.

## Lists and loops

SSIS has [an enumerator for each kind of
list](https://learn.microsoft.com/en-us/sql/integration-services/control-flow/foreach-loop-container), and rows go through a
variable of type Object. Rune has one **For each**, which takes any typed list:

```kdl
var files type="list<StoredFile>"

step find tool=file.list id=sq3m1 {
  connection partner-drop
  path "out/*.csv"
  unchanged-for "1m"
  into files
}
for-each file in="files.Where(f => f.Size > 0).OrderBy(f => f.Modified)" key="file.Path" id=lf7c2 {
  after find on=success
  at-once 4
  // file.Name, file.Size and file.Modified are typed here
} // file
```

**One row or all rows.** A query step gives a typed list of all its rows, unless you set `returns one-row`. Then later
steps read its columns directly, such as `last.Version`. If the query gives no row, or more than one, the step fails. You
can allow *no row*, and its columns can then be null. A value keeps its SQL type when a later step binds it. Otherwise the
driver sends every `DateTime` as `datetime`, and a delete by an exact `datetime2` time finds no row (tested).

**A stored procedure** also gives its return code, as `ReturnCode`, and
the parameters you mark as *output*. Each has a type, and later steps read it by name, such as `load.RowsLoaded`.

**Rows of a query** work in a loop too. Say a step called `find-tables` runs this:

```sql
SELECT s.name AS SchemaName, t.name AS TableName
FROM sys.tables AS t JOIN sys.schemas AS s ON s.schema_id = t.schema_id;
```

SQL Server [describes the
result](https://learn.microsoft.com/en-us/sql/relational-databases/system-dynamic-management-views/sys-dm-exec-describe-first-result-set-transact-sql).
Rune saves that [beside the graph](platform-proposal.md#the-file-format) and gives the compiler a type:

```csharp
public sealed record FindTablesRow(string SchemaName, string TableName);
```

The variable is a `list<FindTablesRow>`. Typing `table.TabelName` is an error at once, and a nullable column becomes
`string?`. SQL Server cannot describe a query on a temp table, so there you type the columns or run it once. At run
time, Rune compares the real columns with the saved ones before the loop starts.

**Very long lists.** A list must fit in a worker's memory. For each also takes a
[Stage](platform-proposal.md#the-canvas) and reads it a page at a time. Every item is recorded separately, which costs
time, so the designer suggests a Data Flow when the items are really rows.

## File steps

| Step | If the target exists | Run again after a crash |
| --- | --- | --- |
| **List**, **Exists** | An unreachable server is an error, not a *no* | Looks again |
| **Make folder** | Fine | Fine |
| **Copy** | Stop, replace or skip. Stop unless you choose | Done if the target has the noted size and hash. Otherwise copies again |
| **Move**, **Rename** | Same | Finishes what is left |
| **Delete** | A missing file is fine, unless you say otherwise | Fine |
| **Zip** | Same as Copy | Same as Copy |
| **Unzip** | Same as Copy, for each file. It refuses paths that lead outside its folder | Skips files that already have the size and checksum noted in the zip, and unpacks the rest |

**List reports the files it skipped:** how many, and why, such as *2 still being written*.

*Archive* is a Move with a date in the path, in C#: `$"archive/{file.Modified:yyyy-MM}/{file.Name}"`. Put **Make
folder** before it, because a missing folder is an error. If the same name comes back, such as `orders.csv` every day,
put the time in the new name too.

**Loading a file twice.** A file that was loaded but not moved is still in the folder at the next start. A retry only
moves it, but a fresh start loads it again. If your load adds rows, write the file's path, size and modified time to a
table of yours [in the same transaction](platform-containers.md#one-transaction), and leave out the files that are already
there. The name alone is not enough, because tomorrow's `orders.csv` would then be skipped.

**Across disks, shares and servers** a file cannot simply be renamed. [.NET copies and then
deletes](https://learn.microsoft.com/en-us/dotnet/api/system.io.file.move). Move does the same in steps you can see: note
the size and hash, copy under a temporary name, check, rename, delete the source if it is still the same file. After a
crash, a target with that size and hash means that only the delete is left.

## SFTP, FTP and file stores

Every file step, source and destination works on a **file store**. Local folders, shares, SFTP, FTP and FTPS come early,
cloud storage later. Each store says what it can do:

| Store | How a finished file appears |
| --- | --- |
| Folder, share | Temporary name, then rename |
| SFTP | Same. The basic protocol [will not rename over an existing file](https://datatracker.ietf.org/doc/html/draft-ietf-secsh-filexfer-02), but OpenSSH has [an addition that does](https://github.com/openssh/openssh-portable/blob/master/PROTOCOL). Without it, *replace* deletes first, and the step warns of the gap |
| FTP, FTPS | Same, but the server decides what happens to an existing file |
| Amazon S3, later | Ordinary buckets [cannot rename](https://docs.aws.amazon.com/AmazonS3/latest/userguide/directory-buckets-objects-rename.html), but [never hold half a file](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html), so Rune writes to the real name |

- **Host keys.** The first time, you see the server's fingerprint and accept it. A different key later stops the step.
  FTPS certificates are checked. Plain FTP is marked *password sent unencrypted*.
- **Broken transfers.** Within one attempt, Rune continues where the server allows it. A new attempt starts over, unless
  you turn on **Resume** and the source has not changed.
- **Files still being written** are skipped by `unchanged-for`. On Windows a folder listing can show an old size and time
  [until the writer closes the file](https://learn.microsoft.com/en-us/windows/win32/sysinfo/file-times) (tested). So Rune
  asks each file itself, and there a file that is still open for writing does not count as finished. The [file
  event](platform-events.md#events) does the same, on every file store.
- **Modified times over FTP** are asked for with the commands that [always answer in
  UTC](https://www.rfc-editor.org/rfc/rfc3659). An old server may have only `LIST`, which gives [local time, and no hour
  for older files](https://cr.yp.to/ftp/list/binls.html). There, a time that only moved by an hour or lost its hour counts
  as the same, so an old file does not look new. But a new file with the same name and size, exactly an hour later, is
  missed.

**Libraries.** [SSH.NET](https://www.nuget.org/packages/SSH.NET) (MIT, updated November 2026) [trusts every host
key](https://github.com/sshnet/SSH.NET/blob/develop/src/Renci.SshNet/Common/HostKeyEventArgs.cs) unless our code says no.
Steps on hosts use [Tmds.Ssh](platform-access.md#which-ssh-library), which can do SFTP too. One library for both is the
aim, so stage 3c starts by testing SFTP with it.

**For FTP and FTPS,** [FluentFTP](https://www.nuget.org/packages/FluentFTP) (MIT) [has
failed](https://github.com/robinrodricks/FluentFTP/issues/347) on FTPS servers that insist on reusing the encrypted
session. Test it on .NET 11 against FileZilla Server and vsftpd before promising FTPS.

## Run a program or PowerShell

```kdl
step mirror tool=program.run id=sr7t2 {
  program "robocopy.exe"
  args "D:/export" "//files/landing/export" "/E"
  success-codes "0..7"
  output lines
  time-limit "30m"
}
```

- **Arguments are a list,** and .NET [does the
  escaping](https://learn.microsoft.com/en-us/dotnet/api/system.diagnostics.processstartinfo.argumentlist).
- **Success codes** are yours to set, and only 0 at first. Robocopy
  [fails from 8 up](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/robocopy).
- **Results:** the exit code, plus the output as `list<string>` or as JSON read into a type you name. Output that does
  not fit fails the step.
- **PowerShell:** a script's parameters appear as typed fields, and what it returns is read into your type. Any error
  stops it, unless you turn that off.
- **Stop and time limits** ask the program to end, wait, then end it with everything it started. On Windows a [job
  object](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects) does this, except for programs started
  through WMI. Linux still needs a test.
- **Account:** the worker's own. For another, use a [worker pool](platform-workers.md) that runs as it.
- **Secrets** go through an environment variable or standard input. Rune warns if you put one in the arguments, where
  other programs may read it.
- **If the worker dies,** the program ends too, and [your setting for unknown
  results](platform-recovery.md#did-it-arrive) decides.

## Run an SSIS package

This extension starts the package on its server and watches it:

```kdl
step load-dw tool=ssis.run id=s9p4x {
  connection ssis-prod
  package "Finance/Nightly/LoadDW.dtsx"
  environment "Production"
  set LoadDate from=window.Start.DateTime
  logging basic
}
```

**In SSISDB:**

1. [`create_execution`](https://learn.microsoft.com/en-us/sql/integration-services/system-stored-procedures/catalog-create-execution-ssisdb-database)
   gives an id and starts nothing. It takes the environment and the 32-bit choice, which SQL Server 2025
   [deprecates](https://learn.microsoft.com/en-us/sql/integration-services/what-s-new-in-integration-services-in-sql-server-2025).
2. Rune saves the id.
3. [`set_execution_parameter_value`](https://learn.microsoft.com/en-us/sql/integration-services/system-stored-procedures/catalog-set-execution-parameter-value-ssisdb-database)
   sets the parameters and logging level.
4. With permission from the Varia Server,
   [`start_execution`](https://learn.microsoft.com/en-us/sql/integration-services/system-stored-procedures/catalog-start-execution-ssisdb-database)
   starts it and returns at once.
5. Rune reads
   [`catalog.executions`](https://learn.microsoft.com/en-us/sql/integration-services/system-views/catalog-executions-ssisdb-database)
   every few seconds. Only status 7, succeeded, is success. New
   [`event_messages`](https://learn.microsoft.com/en-us/sql/integration-services/system-views/catalog-event-messages)
   appear in Rune's log. Later steps can use the id, times and errors.

**If the worker dies,** another one reads the saved id and goes on watching. If the id was lost before step 2, that
execution never started, so Rune makes a new one. If the reply to step 4 was lost, Rune calls it again with the same id.
That is safe, because SSISDB starts an execution only once. If it refuses, Rune reads the status. Anything other than 1,
*created*, means that the first call arrived, and Rune goes on watching.

**Stop** calls
[`stop_operation`](https://learn.microsoft.com/en-us/sql/integration-services/system-stored-procedures/catalog-stop-operation-ssisdb-database)
and waits for the package to end. What it had committed stays. A retry runs the package from its start.

**The account is the hard part.** On your own servers SSISDB [refuses SQL Server
logins](https://learn.microsoft.com/en-us/answers/questions/401120/executing-an-ssis-task-from-a-sql-authentication-l).
With a Windows login from another machine, the package [cannot use that login on a third
server](https://learn.microsoft.com/en-us/sql/integration-services/catalog/ssis-catalog#ssisdb-catalog-and-delegation-in-double-hop-scenarios)
unless an administrator allows full delegation. Two ways avoid that: a Varia worker on the SSIS server, or an Agent job
there.

**Outside SSISDB:**

| | Agent job, with `sp_start_job` | `dtexec` on the worker |
| --- | --- | --- |
| **For** | A package that already has a job. SQL logins work | A `.dtsx` or `.ispac` file, or a package in `msdb` or the package store. The worker needs SSIS installed |
| **Parameters** | Only those saved in the job | All |
| **Result** | [`sp_help_jobactivity`](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-help-jobactivity-transact-sql) and job history. For a job that someone else owns, the login needs only [`SQLAgentOperatorRole`](https://learn.microsoft.com/en-us/ssms/agent/sql-server-agent-fixed-database-roles) in `msdb`, not sysadmin | [Exit code](https://learn.microsoft.com/en-us/sql/integration-services/packages/dtexec-utility) and output |
| **Stop** | [`sp_stop_job`](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-stop-job-transact-sql) | Ends the program |
| **Worker lost during the start** | [No id comes back](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-start-job-transact-sql), and someone else may have started the job, so the result is unknown | The package died too, so the result is unknown |

## Order of work

Delimited files, listing files, typed lists, making folders, and copying, moving and deleting files in folders and on
shares fit stage 1. The rest, except Parquet, Excel and cloud storage, fits stage 3c, after the first server and Functions.
