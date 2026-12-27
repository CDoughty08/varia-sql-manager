# Edit a graph file without touching other lines

## Question

Can the designer change a graph file in place, so that each kind of edit changes only its own lines and undo gives back the
same bytes? This is the point *Files* of [the gate](../../../docs/platform-proposal.md#the-gate-of-stage-0), for the rules
under [The file format](../../../docs/platform-proposal.md#the-file-format) and
[Is a comment safe enough?](../../../docs/platform-designer.md#is-a-comment-safe-enough)

## Answer

**Keep.** A reader for KDL 2 of about 500 lines knows the place of every character, and every edit is a few small
replacements in the text. The text is read again after each group of replacements, so no place is ever carried over from an
older text. Every kind of edit in the task changed exactly the lines written down for it, undo gave back the same bytes, and
broken text was always refused with its line and column.

Two things came out of it that the design does not say yet:

- **A container without a name cannot be waited for.** An If has no name, so no line can say `after` it, and no other Data
  Flow can read a Stage inside it. The editor refuses a wrap in an If if something outside waits for the step or reads its
  rows. This needs a change in the design, [below](#what-would-change-in-the-design).
- **Moving over the edge of a container is more than indentation.** Order wires never cross an edge, so such a wire must
  change with the move. What that means for the lines is in the next section.

### The lines that an edit changes

| Edit | Its lines |
| --- | --- |
| Change, add or remove a setting | Its own line. In a text over several lines, only the lines that differ. If escapes in such a text join or add lines and a changed line cannot be told apart safely, all lines of that text are written again. A step without braces gets them |
| Add a step or container, paste | Only new lines, always directly behind another statement. A container or step without a body gets braces. In a copy, a value that names something outside it gets the path from the new place, [if there is one](#values-that-a-paste-cannot-keep). Wires from outside to the copied steps are not copied, and the result does not list them. Refused if one line waits for a copied step and for one outside, as in `after a b`, because half of a line cannot be copied |
| Delete | The step with the comments directly above it, and the wires to it. If one order wire came in and one went out, the second is changed into a wire past the gap. The same goes for row wires, also if the rows come from an input of the blueprint. The mock counts both kinds together. If the same order wire is there already, the second goes away with its note |
| Rename | The step, and the wires, order lines and values that name it, also `extract` in `extract.keep`. For a container also its closing line. If only a block comment stands there, the name goes behind it. Refused if a value that names it stands beside its own `rows` with the new name, because it would then mean those. A name in a `map` [stays](#what-from-names) |
| Connect, disconnect | One line in the step that receives the wire. A person can write two row wires into one input in the text view. Then a disconnect or delete takes only the one from that step. The rows of a blueprint's own input are connected and disconnected in the same way, with the blueprint as the step they come from |
| Move in or out | The moved lines, only in their indentation. An order wire that would cross an edge ends at the edge instead: its line gets the container's name, or goes to the container. It goes away, with its note, if the same wire is there already, or if it joined the step and the container that the step moves into. A value whose path no longer finds the same thing gets its new, shortest path. All other values stay as they are, also with a path that could be shorter |
| Wrap | As for a move, and a new first and last line |
| Unwrap | The container's first and last line, settings, lanes and note go. Its wires go to the steps that began or ended inside. The note of a wire goes along once, to the first of these steps. A comment behind the wire, on its line, goes to each of them. If no steps are inside, or only in lanes, what waited for the container now waits for what the container waited for. A wire goes away, with its note, if the same wire is there already or if there is nothing left to wait for. If a loose comment ends the container, one empty line keeps it from becoming the note of the next step |
| Change a note | Only the lines of the note that differ |
| Change or rename a parameter or variable | Its line, and for a new name the values and `into` lines that name it |

Two order wires are the same if they name the same step on the same condition. So a step can end up with `after a on=success`
and `after a on=any`, and then both hold.

An order wire that names nothing, because a person deleted its step in the text view, stays as it is. It moves along with its
step and does not stop an edit. An unwrap gives such a wire of the container to the first steps inside, like its other wires. The
file does not list it as a problem.

### Two neighbours with one name

The editor never gives a step the name of a neighbour, but a person can do it in the text view. The file lists it as a problem, and
its steps can still be edited. A wire says only the name, so it always comes from the first of the two. After every edit the
editor looks where each order wire leads. It must be the step that the edit meant, or for the other wires the same step as
before. If not, the edit is refused, and the message asks for a new name for one of the two. So a Connect from the second `check` is
refused, and so is a move that puts the second in front of the first. An edit that would add a third is refused too.

### What the result of an edit says

One check runs after every edit, the same for all kinds. It works out what every name, wire and comment meant before and means
after, with one set of rules for names, and lists each difference:

- **Values and C#** that now mean something else, or nothing, or something where they meant nothing before
- **New wires,** and **wires that are gone.** A wire that now leads to another place is in both lists
- **Comments that are gone,** such as the note of an unwrapped container, and the steps in its lanes

What the edit was asked for is not listed: the changed setting, or the deleted step with all that is in it. Nor are wires between
steps that were pasted together. The wire of a Connect or Disconnect is listed like any other. A value is looked for by its place
in its step and not by its text, so two that look alike are not mixed up. A wire that the edit takes away does not count, so the one
behind it is not taken for it. If an edit took a value or row wire away without saying so to the check, the edit would fail.

These lists do not judge. An unwrap can change when a step runs: if `alarm` ran after the failure of a container with `a` and then
`b`, it now waits for the failure of `b`, and does not run if `a` fails, because `b` then never starts. The result lists the old
wire and the new one, and the designer can show both. It does not say which of them make a difference.

### What `from=` names

`from=` is mostly the name of a step, parameter or variable, but not always. These are all its uses in the design pages:

| Statement | What it names | In an edit |
| --- | --- | --- |
| `in rows from=changed.rows` | The step, Stage or input of the blueprint that gives the rows | A wire |
| `in rows from=...` inside an `output` of a blueprint | The step that fills the output | Changed and listed like a value, but not a wire that can be connected or disconnected |
| `output good type=rows from=rows` | An input of the blueprint or Function | Changed, or listed |
| `parent OrderId from=orders.Id` in a format | The `rows orders` beside it | Stays, because its own statement knows the name |
| `map Address from=ShipAddress` | A column of the rows that come in. The mock also allows a variable there, if no column has that name | Stays, and is listed if it may have been a variable |
| All others: `bind`, `set`, `param`, `connection`, `address`, `table`, `target`, `body`, `batch-size`, `artifact` and so on | A parameter, a variable, a field of a step or the item of a loop | Changed, or listed |

The file does not have the columns that come in, so it cannot say what a `map` names. An edit therefore never changes that name. If it
may be a parameter, a variable, the item of a loop, or a field such as `last.Version`, and an edit changes what it finds, the result lists
it, as with C#. It can then be a column all the same, and the person sees one line too many. A step without a field behind it is no value,
so in a `map` that is always a column, and is not listed. The designer knows the columns and could decide it.

### Steps without an id, and names with a dot

An edit finds a step by its id, and a person can forget the id in the text view. Such a file opens, and the step or container is
listed as a problem with its line. Until the id is there, every edit and copy in that file is refused, as when an id is there
twice. Otherwise an unwrap could take the step away, or a move could leave a wrong wire, and nothing would say so. A step or
container is known by its word, or by the steps in it.

The same goes for a name with a dot, such as `step "a.b"`. The editor never writes one, but a person can. A path is divided at its
dots, so `after a.b` would be a wire from `a`. The name is listed as a problem, and edits wait until it is changed in the text.

### Values that a paste cannot keep

A copied value may name a step that has no name from the new place, because it is in an If or a lane, or is not in this file.
Then the value stays as it is, and the result lists it. That also holds if the name now finds another step, parameter or
variable, and for a wire deeper in the copy. So after a paste into another graph every value is listed that named something outside
the copy, also `from=region` where both files have a `region`. The person decides if it is the right one.

What is the same is decided by the id. Two versions of one graph, or a file and its copy, have the same ids. A paste between them
takes a step with the same id for the same step, also under another name: `from=last.V` becomes `from=first.V`, and nothing is listed.
The same goes for a parameter or variable with the same name in the same container.

### Uses in C# that an edit does not change

C# names a step like a value does: `last` beside it, `versions.last` from outside the container. So its name in C# changes
not only with a rename, but also with a move, wrap, unwrap or delete. The result of each edit lists every place in the file
where C# seems to use a name that now means another thing or nothing, also inside a C# string, and also if it is written with the
longer path. The editor takes as C# what stands behind `value=`, `in=` and `key=`, and behind `if`, `while`, `switch` and `case`. The
mock also has C# behind `when=` and `condition=`. The design pages do not show these words, so a name in them is not listed. P13 decides
the words. For a rename in the sample these are the places below. Wrapping `last` in `versions` lists the same three as its
rename:

- step `last`: `path` of `odd`, `path` of `rejects`, `subject` of `send-sheet`
- loop item `shop`: `key` of the loop itself, the condition of the If, `column ShopId` of `add-shop`, `in` of the loop over
  tills, `path` of `read-till`, `bind shop` of `note-shop`
- variable `shops`: `in` of the loop over shops. The design says that loop lists are always C#

The name of a loop stands for its current item, so it means nothing outside the loop. Inside it, `from=order.lines` is the field
`lines` of the item, also if the loop has a step `lines`. That step is just `lines` there. From outside, `order.lines` is the
step. If a step leaves its loop, or is pasted outside it, the values that name the item are listed as broken and stay as they are,
although the name may still find the loop, or a step in it. C# that names it is listed too.

Uses in `.cs`, `.sql`, `.function` and other files are not looked for.

## Numbers

These decide the answer. They are counts, so they do not depend on the machine:

- 60 steps in 15 containers and 4 lanes, up to three containers deep, 460 lines, with notes, other comments, raw strings and
  texts over several lines
- 232 cases of single edits, refusals and odd files. Each edit of the sample ran in four forms of the file: LF, CRLF, and both
  with a byte order mark
- 10 rows of 200 random edits on the sample, and 10 on the same graph with 1500 more comments, blank lines and odd spacing.
  Each row was undone and done again, comparing all bytes after every step. By hand, 60 rows of each (24,000 edits) also passed
- 5,000 small random graphs with two edits on each. They have variables in containers, loops, lanes, Data Flows, C#, long paths,
  several names on one line, up to three row wires into one input, names in a `map`, wires that name nothing,
  and in a quarter of them names that hide others. In a fifth of them two neighbours may have the same name. The test reads the text
  with a few lines of its own and has its own rules for names. It goes by the ids that an order wire joins, and one may be new or gone
  only where the edit had to change it. The result had to list exactly what changed, and nothing else. A value
  was changed only if its old path did not find the same thing, and was listed only if no path did. By hand, 900,000 also passed
- 20,000 damaged texts were read whole or refused with a place, and 20,000 random values came back the same
- Of 20,000 random texts over several lines with escapes, 14,473 were valid. Each kept its value through a move, a wrap and an
  unwrap, and took a new value exactly
- All 34 KDL examples in `docs/platform-*.md` can be read

To see whether the tests notice a fault, 13 faults were put into this check and what it uses, by hand and one at a time. The last
run of the tests notices each of them. One, a wire with another condition, was only noticed after a case was added for it. Eight
more were put into how wires are cut and copied, and into the paths of variables. The tests noticed all eight.
The same goes for eight in how a `map` is read and in the inputs of a blueprint, and for 15 in where order wires lead, in the copy of
a value, and in the closing line.

Times, only to show the size. Other work ran on the PC, so they are rough. Middle and longest of 200 rounds:

| | 60 steps, 13 KB | 531 steps, 115 KB |
| --- | --- | --- |
| Open | 0.4 ms, 1.7 ms | 3 ms, 24 ms |
| Change a setting | 0.8 ms, 2.1 ms | 15 ms, 36 ms |
| Wrap two steps and unwrap them | 2.5 ms, 21 ms | 54 ms, 77 ms |

## Machine and versions

- Times and the runs by hand: Intel Core Ultra 9 285K, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300, .NET SDK 11.0.100
- In the workflow: GitHub's `windows-latest`, `ubuntu-24.04` and `macos-latest`, .NET SDK 11.0.1xx
- KDL 2 as published in `draft-marchan-kdl2.md`, read on 2026-12-26. No packages

## Run it again

```sh
node prototypes/varia-system/run.mjs graph-files
```

In this folder, `dotnet run --configuration Release --project tests --` and then `random 60` for more rows, `small 200000` for only the small graphs, `timing` for the
times, or `read <files>` to read any KDL files.

## Not tried

- **The test files of the KDL project.** The cases for the reader are our own, written from the text of KDL 2. P42 in the
  [build plan](../../../docs/platform-build-plan.md) is about running the official ones once outside the repository.
- **Changes in nested settings,** such as a column inside `format json { ... }`. They are read and kept, and names in them are
  changed, but no edit addresses them.
- **Two statements on one line.** KDL allows it and Rune does not. The file opens and values can be changed, but an edit that
  needs whole lines is refused, with the place.
- **Names in what `/-` switches off.** KDL takes it as a comment, and so does the editor: it moves along, but names in it are
  neither changed nor listed. In the sample, the switched-off step `archive` still says `after old-files` after a rename of
  `old-files`.
- **The full list of words.** `after`, `undoes`, `restart-if-changed` and `into` count as naming something. P13 may add others.
  The words of steps, containers and lanes are those of the design pages too. A lane with an unknown word counts as a container
  without an id if it holds steps.
- **A step inside a step.** Rune has no such thing. The inner one is read as a setting of the outer one, and no edit finds it.
- **A name that Rune itself brings.** In a catch lane that is `error`. If a step is called `error` too, `from=error.Message` is taken for the
  step. The design does not say yet that a step cannot have this name.
- **A name that the project declares.** If a step gets the name of a project parameter that the graph uses, `from=` then means
  the step. The result lists the value, but cannot say that it meant the parameter. Only a check that knows the project can.
- **A file that changes on disk while it is open,** and bytes that are not UTF-8, which are refused.
- Merging (S0-06), the canvas, and names inside C#.

One assumption: the design shows a path such as `extract.keep` only for a Stage. Here every step in a container is named that
way from outside, so wrapping `last` in `versions` makes `last.Version` into `versions.last.Version`. A step in a lane has no
name outside the lane.

## What would change in the design

- [platform-proposal.md](../../../docs/platform-proposal.md#the-file-format), "Every container ends with its name, as in
  `} // extract`, or with its kind if it has no name, as in `} // if`": every container should have a name, If, Switch and
  While too, so that a wire or a row reader can name it. S1-03 writes down the words, so it is the place to decide this.
- The same page, "An edit touches only the lines it needs": add that a step which crosses the edge of a container also changes
  the wires that would cross it, and the values that name it. C# that names it needs the same new path.
- [platform-designer.md](../../../docs/platform-designer.md#settings-that-are-not-fixed), "Here `from=` is always a name": in a
  `map` it is a column. If a `map` can take a variable too, as in the mock, the two should look different in the file. Then an
  edit could change the one and leave the other. S1-03 is the place for this too.
