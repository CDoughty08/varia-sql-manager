# Merge two versions of a graph file

## Question

Is a merge that knows steps really better than the one that Git has? This is the row *file merge* of stage 0 in the
[build order](../../../docs/platform-proposal.md#build-order), for the rules under
[The file format](../../../docs/platform-proposal.md#the-file-format) and
[Is a comment safe enough?](../../../docs/platform-designer.md#is-a-comment-safe-enough)

## Answer

**Keep.** In all nine cases, and in the three for notes, this merge gives the right file or asks an honest question. Git asks in
nine of the twelve, is right in two, and gives a wrong file without a word in one. Of its nine conflicts, five need no
person, and this merge writes the right file for them. It also does so for the case where Git is wrong. In the other four a
person really has to choose, and the question names the step and not the lines.

**A file without a question can still be wrong.** This merge cannot promise that every clean file is right. Two people can change
things that only fit together in a way that it does not look at. For the product this means: the tests are run after a clean merge,
and the person is shown what changed, before anyone relies on the file. The design has Varia offer the tests there and not run them by
itself. That offer is needed, and so is a view of the changes.

**What this is proven for:**

- The twelve cases in the table
- The [pairs of edits](#pairs-of-edits): 44 kinds, one edit by each side, at every place of 16 small graphs, and on a 17th one for the
  pairs that no other graph has
- The random edits on small graphs with the seeds under [Numbers](#numbers)

In the last two, no file lost something that one side changed, as far as the oracle compares it.

**What it is not proven for:** everything else, and above all the kinds under [Not tried](#not-tried). Other seeds can still give a wrong file, and
[one did](#one-wrong-file-with-another-seed). Each of the thirteen reviews so far found something that this merge or its tests
had missed, so there can be more.

| Two people change | Git | This merge |
| --- | --- | --- |
| Different settings of one step | Right | Right |
| The same setting, with two values | Asks | Asks: *Batch-size of step load* |
| Two steps added at one place | Asks | Right, both are there |
| A step renamed, and a wire added from it | **Wrong**: the new wire has the old name and leads nowhere | Right, the wire has the new name |
| A step moved into a container, and its setting | Asks | Right |
| A step deleted, and its setting | Asks | Asks: *Step count-old. You deleted it. They changed query of step count-old.* |
| Steps wrapped, and one added between them | Asks | Right, the new step is inside |
| One input connected to two steps | Asks | Asks: *In rows of step write-history* |
| Two settings on neighbouring lines | Asks | Right |
| The note, and the name of the step | Asks | Right |
| The note, and the first setting | Right | Right |
| The note, changed by both | Asks | Asks: *The note of step list-shops* |

The design [counts nine cases](../../../docs/platform-proposal.md#the-file-format) but lists none. These nine stand in for them
(P40). The sample is the graph of 60 steps from [S0-05](../graph-files/ANSWER.md). *Right* means the same bytes as a file
that was written down before.

### How it works

1. **Decide.** All three files are read with the reader of S0-05 and compared thing by thing: each step by its id, each setting,
   wire and note by its place in a step. A name counts as what it stands for, so a wire from a renamed step is still the same wire.
   What one side changed is taken, except for a [comment or spaces inside a line](#small-things-in-the-text). What both changed differently is
   a question.
2. **Write.** The file is put together from pieces of the three. A line that nobody changed or moved keeps its bytes. A name in
   `from=` or `after` that would find something else gets the path that finds the right thing. C# and `map` are never rewritten, as in S0-05.
3. **Check.** The merged file is read from the start, and [one check](library/MeaningCheck.cs) compares what it means with the three files, for
   the things listed below. Only if none of them differs is the file handed out. Otherwise the difference is a question.

### What the check looks for

The third part matters most. Two versions can each be right and give a file that reads well and means something else. The check looks
for the things below. It is a list of what is compared, and no promise for every form that they can take. [Not tried](#not-tried) has
the forms that are known to come out without a question.

**Names and form**

- A name in a value, a wire, a `map` or C# that finds another step, variable or loop item than in the file that its line comes
  from, or nothing, or something where it found nothing
- Two neighbours that get one name, also `batch-size` and `batchSize`, which are one name in C#. S0-05 does not say this
- A circle, also one that is closed by a Stage which a Data Flow reads, a wire that joins no neighbours, a container put into itself by two
  moves, and every other problem that the reader knows and neither side had
- A step or setting that `/-` switched off, if one side switches it on and the other changes something in it. The file would have it twice
- Another order of cases, or of settings with one word, than either side wrote. Also two new ones, one from each side, at the same place, because
  nobody has said which comes first. This counts for every word, such as `column`, or `output` in a Split, which can give a row to the first one
  that fits. Only the words in a [short list](library/Version.cs) (`HasNoOrder`) have no order: `bind`, `set`, `map`, `param`, `header`, `in`,
  `parameter`, `var`, `input` and `result`, which have names, `undoes` and `restart-if-changed`, which are sets, and the outputs of the file itself
- A comment that one side wrote or changed and that would be lost

**What waits and what runs**

- A step that no longer waits for another one, or no longer for its success, although nobody took exactly that away. `c` waits for `a`
  by its own wire and through `b`, one side takes the first way away and the other side the second. The check merges what each two steps
  have to do with each other, over all wires, containers and Stages. It is also less if an `if` can leave the first step out now and the
  other one then runs all the same
- A step that still waits for another one, although a side took that away. One side cuts the wire from `publish` to `history`, and the
  other side puts `history` into a new container, which takes the wire along, or puts a step between the two
- A step that runs where neither side let it run. `log-error` runs after a failure of `load`, and `alarm` after `log-error`. If one side lets
  `log-error` run always, `alarm` would run after every good load. The check [plays all four files through](library/RunTable.cs), once without a
  failure and once with each step failing that runs by itself. Whoever reads a Stage that was not filled is not chosen. Without a failure, it also
  asks if a step is left out that both sides let run
- A step that is left out after a failure, although a side let it run behind the step that failed. `alarm` runs if `load` fails, one side
  lets it wait for the success of `log` too, and the other side lets `log` run only after the success of `load`. Then no `alarm` would
  come. The same goes for a new `alarm` behind a container that gets a `catch`, and for a cleanup with `on=any` behind a step that the
  failure blocks now
- A step that was sure to run after a failure and is not any more. Without *Keep going*, no new step begins after a failure except behind it.
  One side takes *Keep going* away because `b` waits for `a` with `on=any`, and the other side takes that wire away because of *Keep going*.
  The same goes for the other items of a loop after one has failed

**What stands around a step**

- A step that is not in the transaction, loop, condition or lane that one side made around it, because the other side had put it
  somewhere else, and the other way round
- A step that has the same kind of thing twice, on two levels, and each side takes away or changes another one of the two. `purge` stands in an `if`
  in another `if`, both for the end of a month. One side takes the inner one away because of the outer one, and the other side the outer one
  because of the inner one, or changes its condition. Then `purge` would run every day. This goes for a condition (`if`, `switch` with its case,
  `while`, and the `catch` that a step is in), a loop, a transaction or one connection, a time limit, a `catch` that takes its error, and every other
  setting of a container that the step or another container around it has too
- One of these things that a side took away and that is still there from another level. One side takes the `if` around `purge` away, so that it
  runs every day. The other side moves the same `if`, or the time limit of a step, one container further out, or moves `purge` into another
  container that has one too. *Keep going* counts here too, but only that of the next container
- A step that is in two loops over the same list, or in two containers with the same `retry`, one from each side. It would run for each item
  twice over
- Two steps that a side put together and that are not together any more. One side puts `save` into a transaction with `load`, so that both commit or
  none does, and the other side takes `load` out of it. The check merges for each two steps what they have in common: one transaction, one
  connection, a retry, a time limit, a `catch`, one turn of a loop, or one condition. It also asks if two steps are in one transaction or
  connection although a side had taken one of them away from the other
- A cleanup that no longer undoes a step, or undoes one that nobody said. `undoes p` means every step in `p`. One side writes `undoes p.load`,
  because `p` has only that one, and the other side adds `load-more` to `p`. A retry would not run `load-more` again, although its rows are gone.
  As in the design, all steps of a transaction or a kept connection count as undone if one of them is. The same goes for `restart-if-changed`

**Where a value comes from**

- An output that is not there. One side takes `output big` out of a Split, and the other side adds a step that reads `split.big`
- A value that comes from another place now, although its name still stands for the same step or variable. A step that is in a new loop
  has a value for each item. A variable holds what the last step before put into it with `into`, so the check compares which steps can
  fill it before the reader, whether for their success or their end, and in which order
- A value that is not there. `report` reads `fetch.Count`, and the other side lets `fetch` run only after a failure, or puts a `catch` around it that
  takes its error, so that `report` runs all the same. For each value, the check looks what its reader finds in each of the runs above. For a
  variable, that is which step filled it last. If one side lets another step fill it and the other side none, that is a question too
- The same for a value that a graph, a loop or another container hands out with `output` or `result`. It is read when all in it has ended, so a
  step in it counts as one before it. One side adds `output total from=n`, and the other side lets another step fill `n`, or none
- A value that still comes from where a side took it away, because the other side reads it over another name. `w` reads `x.rows`, and `x` reads
  `split.big`. One side lets `w` read `split.big` itself, and the other side lets `x` read `split.small`. Then `w` would still get the big ones. The
  same goes for `from=n` that becomes `from=a.Count` because `a` fills `n`, while the other side lets another step fill it. So for each line, the
  check compares all steps that its value comes from, over other steps and over variables that are filled with `into`

### When it asks although the lines do not touch

- One side changes what a step runs (`tool=`, `call=`), and the other side a setting of it. The same goes for `format csv` and
  what is in its block
- Both take the same setting away, and one or both put another one there: `table` for `query` here, `procedure` there. Also in a block of
  a step, such as `left` and `right` of a comparison
- One side wraps two steps, and the other adds one between them. It goes inside without a question only if the new container is a
  plain `sequence`. In a loop, or a sequence with a setting such as `one-transaction`, its author would get something else than he saw
- One side changes how a container runs (its list or condition, its cases, a transaction, a retry, a `catch`), or puts it into a loop or a lane, or
  takes it out of one, and the other side puts a step into it. A `finally` only adds steps behind the others, so it does not count. What
  the graph itself says for all its steps does not count either
- One side makes a loop or a transaction of a container, or gives it a `catch`, and the other side takes a step out of it. If the
  transaction is what one side takes away, nothing is asked
- One side takes a wire away, and the other side adds a step behind it that would have waited over that wire
- One side takes a wire away, and the other side adds another way for the same wait, also if he did not think of the first one. The file
  cannot say what he had in mind
- Each side gives a step, or a block in it, a source, `query`, `table` or `procedure`, where it had none
- One side deletes a step, container or setting, and the other changed or added something in it, took something out of it, or changed the
  order in it. A wire that went because the step that it came from was deleted does not count, and neither does a step or a loose comment
  that both took away

About a note it asks only if both changed it, or if one changed it and the other took away what it stands on. That can be a step, and also a
wire or a setting, because these can have a note too.

If two versions cannot both be read, or a step has no id, or two have one id, or an id has a character other than a letter, digit, dash,
dot or underscore, the merge names the file and the problem, and stops.

## Numbers

These decide the answer. They are counts, so they do not depend on the machine:

- 12 cases, each in four forms of the file (LF, CRLF, both with a byte order mark), each also with the sides swapped, and each in Git
- 379 single cases for the questions above, for indentation, line ends, and for files that cannot be read
- 106,540 pairs of edits, [all pairs of 44 kinds](#pairs-of-edits). 82,086 gave a file and 24,454 gave questions. No file was wrong
- 53,012 small graphs with random edits on both sides. 43,088 gave a file and 9,924 gave questions, 3,687 of these only because the
  third part found that the two versions do not fit together. No file was wrong. In 23,000 of them, containers keep going or stop doing so, and
  hand out values. The workflow runs 9,000. The seeds are 0 to 5,999 and 24,000 from 910 million, and with *Keep going* 3,000 from 0 and 20,000
  from 920 million. Six graphs that had shown faults in an earlier version are tried on every run, so the counts have 12 merges more
- 200 random pairs of edits on the graph of 60 steps, for what the small graphs do not have, such as raw strings: 176 files and 24 with questions
- Beside Git, 1,918 random pairs in which both sides changed the graph. The same oracle judged both:

| | This merge: right file | This merge: asks | This merge: wrong file |
| --- | --- | --- | --- |
| Git: right file | 1,117 | 26 | 0 |
| Git: asks | 361 | 291 | 0 |
| Git: wrong file | 10 | 113 | 0 |

*Wrong* means that the oracle found one of these:

- a lost or doubled id, a broken wire that neither side had, a circle, two sources in one step or block, or an order that nobody chose
- a name with another meaning, a value from another place or one that is not there, or one that still comes from where a side took it away
- a step that waits for less or still waits as above, or that runs where nobody let it run, is left out or is not sure to run as above
- a step that is not in the loop, transaction or lane that a side made around it, or that had two of a kind of which each side changed
  another one or that a side took away
- two steps that no longer have in common what a side gave them, or a step that is undone or not undone against what a side said

With the sides swapped, the bytes and the questions were always the same.

So Git gave a wrong file without a word in 123 of 1,918, about 6 in 100. In 26 this merge asks although
the file of Git is right. The random edits are not like the work of people, so the shares say nothing about real files.

### One wrong file with another seed

These runs are not in the counts above. A review of this version ran 8,000 random graphs from seed 777 million, and graph 777005635 gave a wrong file.
The other 7,999 were then run again by themselves and gave none. Neither did 5,000 from seed 777005636, nor 5,000 with *Keep going* from 555 million.

One side renames a step, and now a variable and a step in one container have the same name. A line `undoes` with that name could then
mean the variable or the step. The other side adds a step to the container, and the file comes without a question. The version of the first side already
has the name twice. The kind is under [Not tried](#what-the-merge-does-not-see) as *a name that one side has twice already*. To see it, run `random 1 777005635`.

### How far the oracle goes

An oracle in the tests judges the pairs and the random files. It reads the text by itself, line by line, and has its own rules for names, wires and
notes. It shares no code with the merge or the reader. It says if a file is right, but not if a question was needed. For that there are only the
single cases and the comparison with Git. The long runs found faults in both. Where the merged file was right, the oracle or the way of making the
edits was corrected. Where it was not, the merge was.

The oracle finds only what it compares: most of the list above was added when a review had found a fault there. The edits do not write the same
`var` line twice into one block, because the oracle cannot tell the two apart. A single case has that.

### Pairs of edits

This shows which combinations were tried. Sixteen small graphs have together a chain, containers, a loop, a `catch` and a `finally`, transactions on
two levels, a time limit, variables, Stages, one of them read inside a loop, *Keep going*, a switch, a comparison with blocks, a Split, and a
condition and a loop on two levels, two alike beside each other, values that a graph,
a sequence and a loop hand out, rows that go over several steps, and cleanup steps that undo a container or a step in it. At every place where it is
possible, one side does one of these and the other side one of these:

- cut a wire, add a wire, change its condition, put a step between two, add one behind another
- wrap in a `sequence` or a loop, unwrap, move, delete
- add a `catch` or a `finally`, make a loop, an `if` or a transaction of a container
- read a value at the end of a container, read the same value over another name, read other rows
- read a value, a variable or a Stage, fill a variable, take a setting away
- move a setting, a condition or a loop to the container around it, let another step fill a variable
- change a condition, a list, a transaction or a time limit, make a plain `sequence` of an `if` or a loop
- let a container keep going, or no longer. Take a `catch` away. Add a case, or take one away
- let a step undo another one or a container, or let it undo more or less than before
- take another source, give a block one, add a column, add an output, take one away, or read one
- rename, change a tool, change a note

A 17th graph has a bit of everything. There, only the pairs of kinds are tried that no other graph has together. These are 1,965 edits, and
each of the 990 pairs of kinds occurs. The version before this one, judged by the same oracle, gave 469 wrong files here and asked 23,985 times.
Two things differ from a merge of each fact by itself and are still no question. In 3,510 files, a step waits for one more than either side let
it, and in 983 a step is left out after a failure that it had nothing to do with. Both are explained under [Not tried](#what-the-merge-does-not-see). They need one
side to add, wrap or move something, or to add a `catch`, a `finally` or a new reader of a Stage, or to change a condition. For the exact pairs,
run `pairs all`.

What the last check, for two steps, costs: all 469 wrong files are questions now, and no other pair asks. Of the first 6,000 random graphs, 847 have
questions instead of 840, and of the first 3,000 with *Keep going* 781 instead of 779. Of the 1,918 pairs beside Git, 430 ask instead of 428. In 26 of
the 430 the file of Git was right.

### Faults put in by hand

To see whether the tests notice a fault, faults were put in by hand, one at a time, whenever a part was new. Every one that changed something was noticed:

| Part, oldest first | Faults | Noticed by the single cases | Of these, only after a case was added or made stricter |
| --- | --- | --- | --- |
| The first version | 22 | Not counted apart | |
| Waiting, containers, sources, closing lines | 20 | Not counted apart | |
| Where a value comes from, names of containers, indentation, changed lines | 21 | Not counted apart | |
| What is taken out of a deleted step, the order of the steps that fill a variable, indentation | 13 | 13 | 4 |
| Which steps run, what stands around a step, lanes, settings that `/-` switches off | 26 | 24, the random graphs the other 2 | 5 |
| Steps left out after a failure, one failure of several is enough | 7 | 7 | 1 |
| Waits that a side took away | 8 | 8 | 1 |
| Stages, values that are not there, steps in an `if`, the order of new cases | 24 | 21, the random graphs the other 3 | Some |
| Sources in a block, the order of outputs, *Keep going*, outputs that are gone, new cases, settings on two levels | 25 | 20, the pairs the other 5 | 4 |
| The rule for two levels | 24 | 24 | 2 |
| What is still there from another level | 23 | 23 | 4 |
| What is read at the end of a container, where a value comes from over other steps | 23 | 23 | 5 |
| What two steps have to do with each other | 34 | 34 | 7 |

Eight more changed nothing, so the code they were in is gone: six in the rule for two levels, and one in each of the last two parts.

### Time

Only to show the size, with other work on the PC: a merge of the sample of 60 steps takes 55 ms in the middle, and
the longest of 200 took 130 ms. It grows faster than the graph. One merge of a chain of small steps took 0.4 s for 300 steps, 3.7 s for
1,000 and 17.0 s for 2,000. Nothing was done about that, so a merge of very large graphs needs work before it is used.

## Machine and versions

- Times and the runs by hand: Intel Core Ultra 9 285K, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300, .NET SDK 11.0.100,
  Git 2.52.0
- In the workflow: GitHub's `windows-latest`, `ubuntu-24.04` and `macos-latest`, .NET SDK 11.0.1xx, and the Git that is there
- The table is the same with Git's `--diff-algorithm=histogram`, which a merge of branches uses. No packages

## Run it again

```sh
node prototypes/varia-system/run.mjs graph-merge
```

In this folder, `dotnet run --configuration Release --project tests --` and then `table` for the table with the questions, `random 100000 <first
seed>` for more graphs, `pairs all` for every pair of kinds of edits with its numbers, `git 3000` for the comparison with Git, `timing`, or `files
<base> <yours> <theirs>` to merge three files.

## Not tried

### What the merge does not see

These come out without a question, and only a test or a person can notice them. They are kinds, and the examples are not all there is.

- **Changes that only fit together by a rule or a text that the merge does not know.** It reads no SQL, has no list of the settings of each tool, and
  only the compiler will know the rules of the design:
  - A new `@name` in a `query`, and the `bind` for it that the other side removes. Also whether a cleanup really undoes what it names
  - Settings that exclude each other, other than the three sources `query`, `table` and `procedure`, such as *one transaction* and *Keep going*
  - A container and a step in it. One side makes a `sequence` one transaction, and the other side changes a wire in it to `on=failure`, which the
    design refuses there, or gives a step in it another connection, so that it is not in the transaction. Or a step has `into` in a container in
    which steps may not change outer variables, such as a loop that gets *Keep going*
  - C# behind words that the reader does not know as C#, such as `when=`, and names in `.cs`, `.sql` and `.function` files
- **One thing that is there twice or said in two ways, and each side takes another one away.** Then nothing is left:
  - Two steps that do the same, such as two that empty one table, or two cleanup steps with `undoes load`. The merge knows this only for waits, runs,
    values and what is around a step on two levels, as above. Two `bind` that read the same value also count as two things. And if both add a step
    that sends the same mail, both are there
  - A step in an `if` for the end of a month whose `query` has the same condition, or a step before it that does nothing on other days. The merge
    compares two levels only by their words, and of two words for one thing it knows only *one transaction* and *keep one connection*
- **Something that is taken away and written again elsewhere,** if it is not one of the things above. One side deletes a step, and the other side
  replaces it by a new one with another id that does the same. Or one side takes a `query` or an `undoes` away, and the other side moves that
  line to another step. The merge sees one thing that both took away and a new one
- **What a changed step, container, variable or loop hands out, and values on ways that the check does not follow:**
  - `from=price.rejected` stays, also if `price` now calls a file without that output. Only whether the step still has an `output` line of that name
    is compared. If one side changes `output most from=b.x` of a container to `from=c.x`, a new reader of `most` gets that without a question.
    `from=n` stays if the `value=` or the type of `var n` changes. If one side changes `for-each shop in=shops` to `in=offices`, a new value
    `from=shop.TillCount` in a step that is in the loop already comes without a question. Only a new step in the loop asks
  - A value over another name, if the way there goes over the item of a loop or the `value=` of a variable. The check follows steps, `into`, and
    what a container hands out
  - A variable that is changed in another way than with `into`, such as in C#, and a result that is filled other than with `from=` or `value=` in its
    own line, such as with `add` in a step. The reader of S0-05 does not know a result by its name
  - `error` in a `catch`. One side adds `value="error.Message"` to a step in it, and the other side moves that step out of the `catch`, or into
    the `finally`, where `error` means nothing. The reader of S0-05 does not know that name, so S1-03 has to teach it
- **A name that one side has twice already.** A variable and a step in one container have the same name, or two neighbours have one name or
  one name in C#. The merge asks if the two come together only in the merged file. If the version of one side has both, or the base has, it is not proven what a
  line with that name means in the merged file, whether it is a value, a wire or an `undoes`. The check then takes what the reader of
  S0-05 finds first. [One such file](#one-wrong-file-with-another-seed) was wrong
- **A step that waits for more than before,** because each side added a wire, to this step or to one before it. It can then also be skipped more
  often when a step fails that it had nothing to do with. If a side took that wait away, it asks. `c` is a new cleanup behind `b` with `on=any`,
  and the other side puts `b` behind `a`. If `a` fails, `b` is blocked, and `c` too. Neither side let `c` run behind `a`. Without *Keep going*,
  the design does not promise that `c` starts after that failure, and asking here would also ask each time that one side puts a step between two
  others and the other side adds one behind them
- **Runs that the check does not play through:** when two steps fail in one run, or after an `End` step or a *Break*. The check lets one step fail at
  a time, and only one that runs without another failure. It takes every `if` and `case` as run, except for whether a step behind it still
  waits for what is in it, and every loop as having an item. One side makes a loop of a container, and the other adds a step behind it: if the
  list is empty, that step runs and nothing before it did
- **Two steps that have something else in common** than the things above, such as a setting of their container that this merge does not know. It also
  says nothing if each side puts another step into the same transaction, so that the two are in it together, or if both steps leave it

### Small things in the text

These change nothing in what runs:

- **A comment or spaces inside a line.** If one side only takes a comment out of a line, or changes the spaces in it, and the other side changes something in
  that line, the line of the other side is taken. So the comment is back, or the spaces are the old ones, without a question. Git gives a conflict there
- **Blank lines and indentation** are never asked about. If both sides changed the same blank lines, the longer piece stays
- **A loose comment, which belongs to no step, changed by both.** Both texts are then in the file. The same goes for a step that `/-`
  switches off, if it stays off

### Questions and files

- **A person at work.** Nobody has judged yet if the questions are clear. A question can also give a reason that is not the real one. One about
  `undoes` or `restart-if-changed` can speak of a value that is not there, although these lines take no value and the real point is which steps they name
- **Answering a question.** The result is a file or a list. A question that comes only from the third part is not shown while there
  are others, so answering the first ones can bring new ones
- **A variable renamed on one side and used in a new line on the other.** A variable has no id, so the rename looks like one that
  went and one that came. The merge asks. The same goes for a `case` with another condition
- **A file with two statements on one line, or a block that `/-` switches off inside a statement.** It is refused with its line
- **More than two versions,** Git's merge with several common ancestors, and running it as a merge driver

## What would change in the design

- [platform-designer.md](../../../docs/platform-designer.md#is-a-comment-safe-enough), "It asks only if both people changed the note, or if one
  changed it and the other deleted the step": say that a wire or a setting can also be what was deleted.
- [platform-proposal.md](../../../docs/platform-proposal.md#the-file-format), "In a nine-case merge test, statement-per-line files conflicted
  twice": on these nine cases Git conflicts in seven and is wrong in one. The cases are not the same ones, so the two counts cannot
  be compared, but the sentence should name its cases or use these.
- The same page, "a clean text merge can still produce a broken graph": that holds, and also for this merge there are pairs of
  changes that no reading of the file finds. So the offer to run the tests after a clean merge should stay. The page
  should also say there that Varia shows the person what the merge changed, because a clean file is not promised to be right.
- Which one a name finds if a variable and a step in one container are called the same, or are the same in C#. The reader takes the
  variable, also for `outer.x`, where a variable cannot be seen from outside. The merge asks if the two come together only in the merged
  file. If one side has both already, it can miss a wrong meaning. So S1-03 needs a rule.
- A circle over a Stage, where two Data Flows wait for each other, should be a problem of the file. The reader of S0-05 does not see it, so
  this is for S1-03. The merge finds it by itself.
- Two neighbours whose names are the same in C# should be a problem of the file. S0-05 suggests this for S1-03 too.
