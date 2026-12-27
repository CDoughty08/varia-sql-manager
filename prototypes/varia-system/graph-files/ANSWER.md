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
| Add a step or container, paste | Only new lines, always directly behind another statement. A container or step without a body gets braces. A value in the copy that names something outside it gets the path from the new place, [if there is one](#values-that-a-paste-cannot-keep) |
| Delete | The step with the comments directly above it, and the wires to it. If one order wire came in and one went out, the second is changed into a wire past the gap. The same goes for row wires. The mock counts both kinds together. If the same order wire is there already, the second goes away with its note |
| Rename | The step, and the wires, order lines and values that name it, also `extract` in `extract.keep`. For a container also its closing line |
| Connect, disconnect | One line in the step that receives the wire |
| Move in or out | The moved lines, only in their indentation. An order wire that would cross an edge ends at the edge instead: its line gets the container's name, or goes to the container. It goes away, with its note, if the same wire is there already, or if it joined the step and the container that the step moves into. A value that names a moved step gets its new path |
| Wrap | As for a move, and a new first and last line |
| Unwrap | The container's first and last line, settings, lanes and note go. Its wires go to the steps that began or ended inside. The note of a wire goes along once, to the first of these steps. If no steps are inside, or only in lanes, what waited for the container now waits for what the container waited for. A wire goes away, with its note, if the same wire is there already or if there is nothing left to wait for. If a loose comment ends the container, one empty line keeps it from becoming the note of the next step |
| Change a note | Only the lines of the note that differ |
| Change or rename a parameter or variable | Its line, and for a new name the values and `into` lines that name it |

Two order wires are the same if they name the same step on the same condition. So a step can end up with `after a on=success`
and `after a on=any`, and then both hold.

An order wire that names nothing, because a person deleted its step in the text view, stays as it is. It moves along with its
step and does not stop an edit. An unwrap gives such a wire of the container to the first steps inside, like its other wires. The
file does not list it as a problem. If a step beside it gets that name later, it is a wire from that step.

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
variable. So after a paste into another file every value is listed that named something outside the copy, also
`from=region` where both files have a `region`. The person decides if it is the right one.

### Uses in C# that an edit does not change

C# names a step like a value does: `last` beside it, `versions.last` from outside the container. So its name in C# changes
not only with a rename, but also with a move, wrap, unwrap or delete. The result of each edit lists every place in the file
where C# seems to use a name that is now another one or gone, also inside a C# string. For a rename in the sample these are
the places below. Wrapping `last` in `versions` lists the same three as its rename:

- step `last`: `path` of `odd`, `path` of `rejects`, `subject` of `send-sheet`
- loop item `shop`: `key` of the loop itself, the condition of the If, `column ShopId` of `add-shop`, `in` of the loop over
  tills, `path` of `read-till`, `bind shop` of `note-shop`
- variable `shops`: `in` of the loop over shops. The design says that loop lists are always C#

The name of a loop stands for its current item, so it means nothing outside the loop. Inside it, `from=order.lines` is the field
`lines` of the item, also if the loop has a step `lines`. That step is just `lines` there. From outside, `order.lines` is the step. If a step leaves its loop, or is pasted
outside it, the values that name the item are listed as broken and stay as they are, although the name may still find the loop, or a step in it. C# that names it is
listed too, except in a pasted step, as below.

Uses in `.cs`, `.sql`, `.function` and other files are not looked for. C# in a pasted step is listed if it names a copied
step that got a new name, but not if it names something outside the copy.

## Numbers

These decide the answer. They are counts, so they do not depend on the machine:

- 60 steps in 15 containers and 4 lanes, up to three containers deep, 460 lines, with notes, other comments, raw strings and
  texts over several lines
- 161 cases of single edits, refusals and odd files. Each edit of the sample ran in four forms of the file: LF, CRLF, and both
  with a byte order mark
- 10 rows of 200 random edits on the sample, and 10 on the same graph with 1500 more comments, blank lines and odd spacing.
  Each row was undone and done again, comparing all bytes after every step. By hand, 60 rows of each (24,000 edits) also passed
- 5,000 single edits on small random graphs with variables in containers and with loops, where a field of the item is often also
  the name of a step. Each value meant the same afterwards, or was in the result. By hand, 30,000 also passed
- 20,000 damaged texts were read whole or refused with a place, and 20,000 random values came back the same
- Of 20,000 random texts over several lines with escapes, 14,473 were valid. Each kept its value through a move, a wrap and an
  unwrap, and took a new value exactly
- All 34 KDL examples in `docs/platform-*.md` can be read

To see whether the tests notice a fault, ten faults were put in by hand, one at a time. The first run missed one of them in
the single edits, a text that moves unevenly. That case is now stricter and catches it.

A review then found two faults that these tests had missed, both in texts with escapes over several lines: a new value could
be written wrongly, and a move could change the value. Both are corrected. A changed text is now read back before it is
accepted. The random texts with escapes above were added for this, and they fail with either fault.

A second review found that a step without an id could be lost. It also took two kinds of names out of the reader of the graph,
`undoes` and names in nested settings, and no test failed. There are cases for all of it now. Eight faults put in by hand in
these places, one at a time, were all caught.

A third review found that an unwrap lost the note of the container's own wire, and the order around a container without steps
of its own. It also found that a step could leave its loop without a word, and two edits that stopped with a poor error. All
are corrected. The eight new cases failed before that, and 11 faults put in by hand in these places were all caught.

A fourth review found that deleting a Data Flow whose Stage is read elsewhere lost the order around it, that a pasted value could
take its data from another step without a word, and that loose comments of an unwrapped container with nothing but lanes stood
one level too deep. All are corrected. The five new cases for them fail with the code from before. Eight faults put in by hand in
these places were all caught. The random test now also checks the order around a deleted step.

A fifth review found that a wire was not seen if its step has a `rows` line with the name of the step before, that one order wire
which names nothing stopped every move, wrap and unwrap, that a delete could lose the condition of a wire, and that a name with a dot
made a wrong wire. The fix also found that a delete could leave an input without rows, if another input of that step took the same
rows. All are corrected. 14 of the 16 new cases fail with the code from before, and the other two pin what already worked. Eight
faults put in by hand in these places were all caught. The sample has none of these shapes, so only the single edits cover them.

A sixth review found that a step could get another variable with the same name through a move without a word, and that a field of a
loop's item was taken for a step of the loop with that name. The small random graphs were added for this. They work out what a value
means without the reader of the graph, and found one more: a step that left two loops at once could get a step in place of a field of
the item. All are corrected. Of the nine new cases, six fail with the code from before, and so do the small graphs. Eight faults put
in by hand in these places were all caught, one of them only after the ninth case was added for it.

Times, only to show the size. They are from before the last four corrections, and other work ran on the PC, so they are rough. Middle and longest of 200 rounds:

| | 60 steps, 13 KB | 531 steps, 115 KB |
| --- | --- | --- |
| Open | 0.4 ms, 3.3 ms | 5 ms, 31 ms |
| Change a setting | 0.7 ms, 5.7 ms | 16 ms, 78 ms |
| Wrap two steps and unwrap them | 3.0 ms, 34 ms | 74 ms, 151 ms |

## Machine and versions

- Times and the runs by hand: Intel Core Ultra 9 285K, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300, .NET SDK 11.0.100
- In the workflow: GitHub's `windows-latest`, `ubuntu-24.04` and `macos-latest`, .NET SDK 11.0.1xx
- KDL 2 as published in `draft-marchan-kdl2.md`, read on 2026-12-26. No packages

## Run it again

```sh
node prototypes/varia-system/run.mjs graph-files
```

In this folder, `dotnet run --configuration Release --project tests --` and then `random 60` for more rows, `timing` for the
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
- **A name that the project declares.** If a step gets the name of a project parameter that the graph uses, `from=` then means
  the step. The same goes for a value that moves to where a step or variable has that name: it named nothing in this file before, so it
  is not in the result. Only a check that knows the project can see that.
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
