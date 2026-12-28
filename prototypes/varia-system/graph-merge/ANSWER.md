# Merge two versions of a graph file

## Question

Is a merge that knows steps really better than the one that Git has? This is the row *file merge* of stage 0 in the
[build order](../../../docs/platform-proposal.md#build-order), for the rules under
[The file format](../../../docs/platform-proposal.md#the-file-format) and
[Is a comment safe enough?](../../../docs/platform-designer.md#is-a-comment-safe-enough)

## Answer

**Keep.** In all nine cases, and in the three for notes, this merge gives the right file or asks an honest question. Git asks in
nine of the twelve, is right in two, and gives a wrong file without a word in one. Of its nine conflicts, five need no
person, and this merge writes the right file for them. It also does so for the case where Git is wrong. In the other four a person really has to
choose, and the question names the step and not the lines.

**What this is proven for.** First, the twelve cases. Beyond them, every pair of [44 kinds of edits](#pairs-of-edits), one by each side, at every
place of 16 small graphs and on a 17th one, and random edits on more graphs. In none of these does the file lose, without a question, something
that one side changed, as far as the oracle compares it. It is not proven for what no such edit does, for more edits at once than the random ones
make, or for the pairs under [Not tried](#not-tried). Each of the twelve reviews so far found something that this merge or its tests had missed, so
there can be more. The offer to run the tests after a clean merge is needed for that.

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
   What one side changed is taken. What both changed differently is a question.
2. **Write.** The file is put together from pieces of the three. A line that nobody changed or moved keeps its bytes. A name in
   `from=` or `after` that would find something else gets the path that finds the right thing.
3. **Check.** The merged file is read from the start, and [one check](library/MeaningCheck.cs) compares what everything in it means with the three
   files. Only if nothing differs is it handed out. Otherwise the difference is a question.

The third part matters most. Two versions can each be right and give a file that reads well and means something else. The check
turns each of these into a question:

- A name in a value, a wire, a `map` or C# that finds another step, variable or loop item than in the file that its line comes
  from, or nothing, or something where it found nothing. C# and `map` are never rewritten, as in S0-05
- Two neighbours with one name, also `batch-size` and `batchSize`, which are one name in C#. S0-05 does not say this
- A circle, also one that is closed by a Stage which a Data Flow reads, a wire that joins no neighbours, a container put into itself by two moves,
  and every other problem that the reader knows and neither side had
- A step that no longer waits for another one, or no longer for its success, although nobody took exactly that away. `c` waits for `a`
  by its own wire and through `b`, one side takes the first way away and the other side the second. The check merges what each two steps
  have to do with each other, over all wires, containers and Stages, and the file may not let a step wait for less. It is also less if an `if`
  can leave the first step out now and the other one then runs all the same
- A step that still waits for another one, although a side took that away. One side cuts the wire from `publish` to `history`, and the
  other side puts `history` into a new container, which takes the wire along, or puts a step between the two. The old line is gone on
  both sides and the new one is only in one, so no line shows it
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
- A step that has the same kind of thing twice, on two levels, and each side takes away or changes another one of the two. `purge` stands in an `if`
  in another `if`, both for the end of a month. One side takes the inner one away because of the outer one, and the other side the outer one
  because of the inner one, or changes its condition. Then `purge` would run every day. This goes for a condition (`if`, `switch` with its case,
  `while`, and the `catch` that a step is in), a loop, a transaction or one connection, a time limit, a `catch` that takes its error, and every other
  setting of a container that the step or another container around it has too
- One of these things that a side took away and that is still there from another level. One side takes the `if` around `purge` away, so that it
  runs every day. The other side moves the same `if`, or the time limit of a step, one container further out, or moves `purge` into another
  container that has one too. The old one is gone on both sides and the new one is only in one, so no container shows it. The check merges what a
  step has of each kind as one thing, wherever it stands. *Keep going* counts here too, but only that of the next container
- A step that is in two loops over the same list, or in two containers with the same `retry`, one from each side. It would run for each item
  twice over
- A step that is not in the transaction, loop, condition or lane that one side made around it, because the other side had put it
  somewhere else, and the other way round. What stands around each step is compared piece by piece
- Two steps that a side put together and that are not together any more. One side puts `save` into a transaction with `load`, so that both commit or
  none does, and the other side takes `load` out of it. Each step alone is where its author put it. The check merges for each two steps what they
  have in common: one transaction, one connection, a retry, a time limit, a `catch`, one turn of a loop, or one condition. It also asks if two
  steps are in one transaction or connection although a side had taken one of them away from the other
- A cleanup that no longer undoes a step, or undoes one that nobody said. `undoes p` means every step in `p`. One side writes `undoes p.load`,
  because `p` has only that one, and the other side adds `load-more` to `p`. A retry would not run `load-more` again, although its rows are gone.
  The check compares each step that is undone by itself, and as in the design, all steps of a transaction or a kept connection if one of them is.
  The same goes for `restart-if-changed`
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
  check compares all steps that its value comes from, over any number of other steps and variables
- A step or setting that `/-` switched off, if one side switches it on and the other changes something in it. The file would have it twice
- Another order of cases, or of settings with one word, than either side wrote. Also two new ones, one from each side, at the same place, because
  nobody has said which comes first. This counts for every word, such as `column`, or `output` in a Split, which can give a row to the first one
  that fits. Only the words in a [short list](library/Version.cs) (`HasNoOrder`) have no order: `bind`, `set`, `map`, `param`, `header`, `in`,
  `parameter`, `var`, `input` and `result`, which have names, `undoes` and `restart-if-changed`, which are sets, and the outputs of the file itself
- A comment that would be lost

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
  hand out values. The workflow runs 9,000
- 200 random pairs of edits on the graph of 60 steps, for what the small graphs do not have, such as raw strings: 176 files and 24 with questions
- Beside Git, 1,918 random pairs in which both sides changed the graph. The same oracle judged both:

| | This merge: right file | This merge: asks | This merge: wrong file |
| --- | --- | --- | --- |
| Git: right file | 1,117 | 26 | 0 |
| Git: asks | 361 | 291 | 0 |
| Git: wrong file | 10 | 113 | 0 |

*Wrong* means that the oracle found a lost or doubled id, a broken wire that neither side had, a name with another meaning, a value from another
place or one that is not there, a step that waits for less or still waits as above, a circle, a step that runs where nobody let it run or is left
out or not sure to run as above, one that is not in the loop, transaction or lane that a side made around it, one that had two of a kind of which
each side changed another one or that a side took away, two steps that no longer have in common what a side gave them, a step that is undone or not
undone against what a side said, a value that still comes from where a side took it away, two sources in one step or block,
or an order that nobody chose. With the sides swapped, the bytes and the questions were always the same.

So Git gave a wrong file without a word in 123 of 1,918, about 6 in 100. In 26 this merge asks although
the file of Git is right. The random edits are not like the work of people, so the shares say nothing about real files.

An oracle in the tests judges the random files. It reads the text by itself, line by line, and has its own rules for names, wires and notes. It
shares no code with the merge or the reader. It says if a file is right, but not if a question was needed. For that there are only the single cases
and the comparison with Git. The long runs found faults in both. Where the merged file was right, the oracle or the way of making the edits was
corrected. Where it was not, the merge was. The graphs of this version are 6,000 with seeds from 0 and 24,000 with seeds from 910 million, and with
*Keep going* 3,000 from 0 and 20,000 from 920 million. An earlier version passed 180,000 without it, and six of these that had shown faults are
tried on every run, so the counts above have 12 merges more. The oracle finds only what it compares: most of the list above was added when a review
had found a fault there. The edits do not write the same `var` line twice into one block, because the oracle cannot tell the two apart. A single
case has that.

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
it, and in 983 a step is left out after a failure that it had nothing to do with. Both are explained under [Not tried](#not-tried). They need one
side to add, wrap or move something, or to add a `catch`, a `finally` or a new reader of a Stage, or to change a condition. For the exact pairs,
run `pairs all`.

What the last check, for two steps, costs: all 469 wrong files are questions now, and no other pair asks. Of the first 6,000 random graphs, 847 have
questions instead of 840, and of the first 3,000 with *Keep going* 781 instead of 779. Of the 1,918 pairs beside Git, 430 ask instead of 428. In 26 of
the 430 the file of Git was right.

To see whether the tests notice a fault, faults were put in by hand, one at a time, whenever a part was new: 22 into the first version, 20
into waiting, containers, sources and closing lines, 21 into where a value comes from, names of containers, indentation and changed
lines, and 13 into what is taken out of a deleted step, the order of the steps that fill a variable, and indentation. All are noticed, the
last 13 by the cases that are written down. Four of these 13 were noticed only after a case was added for each. Then 26 more were put into
which steps run, what stands around a step, lanes, and settings that `/-` switches off. The written cases notice 24 of them, five only
after a case was added for each, and the random graphs of the workflow notice the other two. The next 7 went into steps that are left out
after a failure, and into the rule that one failure of several is enough. The written cases notice all 7, one only after a case was added.
The next 8 went into waits that a side took away, with the same result. The last 24 went into Stages, values that are not there, steps in
an `if`, and the order of new cases. The written cases notice 21, some only after a case was added, and the random graphs notice the other three.
Then 25 more went into sources in a block, the order of outputs, *Keep going*, outputs that are gone, new cases, and settings on two levels. The
written cases notice 20, four only after a case was added, and the pairs notice the other five.
Then 24 went into the rule for two levels. The single cases notice all, two only after a case was added. Six more
changed nothing, so the code they were in is gone. Then 23 went into what is still there from another level. The single cases notice all, four
only after a case was added. Then 23 went into what is read at the end of a container, and into where a value comes from over other steps. The
single cases notice all, five only after a case was added or made stricter. One more changed nothing, and its code is gone.
The last 34 went into what two steps have to do with each other. The single cases notice all, seven only after a case was added or made stricter. One
more changed nothing, and its code is gone.

Time, only to show the size, with other work on the PC: a merge of the sample of 60 steps takes 55 ms in the middle, and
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

- **What the file does not say.** These come out without a question, and only a test or a person can notice them:
  - Two settings of one step that only fit together, such as a new `@name` in a `query` and the `bind` for it that the other side
    removes. The merge does not read SQL
  - A variable that is changed in another way than with `into`, such as in C#
  - A step with `into` in a container in which steps may not change outer variables, such as a loop that gets *Keep going*. Only the compiler
    will know that rule
  - A step that waits for more than before, because each side added a wire, to this step or to one before it. It can then also be skipped more
    often when a step fails that it had nothing to do with. If a side took that wait away, it asks. `c` is a new cleanup behind `b` with `on=any`,
    and the other side puts `b` behind `a`. If `a` fails, `b` is blocked, and `c` too. Neither side let `c` run behind `a`. Without *Keep going*,
    the design does not promise that `c` starts after that failure, and asking here would also ask each time that one side puts a step between two
    others and the other side adds one behind them
  - What runs when two steps fail in one run, or after an `End` step or a *Break*. The check lets one step fail at a time, and only one that runs
    without another failure. It takes every `if` and `case` as run, except for whether a step behind it still waits for what is in it, and every
    loop as having an item. One side makes a loop of a container, and the other adds a step behind it: if the list is empty, that step runs and
    nothing before it did
  - Two steps that do the same. Two steps empty the same table, or two cleanup steps have `undoes load`, and each side deletes another one because
    the other one was enough. The merge knows this only for waits, runs, values and what is around a step on two levels, as above. Two `bind` that
    read the same value also count as two things. And if both add a step that sends the same mail, both are there
  - Something that is taken away and written again elsewhere, if it is not one of the things above. One side deletes a step, and the other side
    replaces it by a new one with another id that does the same. Or one side takes a `query` or an `undoes` away, and the other side moves that
    line to another step. The merge sees one thing that both took away and a new one
  - Two steps that have something else in common than the things above, such as a setting of their container that this merge does not know. It also
    says nothing if each side puts another step into the same transaction, so that the two are in it together, or if both steps leave it
  - Whether a cleanup really undoes what it names. The merge does not read its SQL
  - One thing said in two ways. A step is in an `if` for the end of a month, and its `query` has the same condition, or a step before it does
    nothing on other days. Each side takes away another one, and nothing is left. The merge compares two levels only by their words, and of two
    words for one thing it knows only *one transaction* and *keep one connection*
  - Settings that exclude each other, other than the three sources, such as *one transaction* and *Keep going*. The merge has no list of the
    settings of each tool
  - A container and a step in it that only fit together. One side makes a `sequence` one transaction, and the other side changes a wire in it
    to `on=failure`, which the design refuses there, or gives a step in it another connection, so that it is not in the transaction. Only the
    compiler will know these rules
  - What a changed step, container, variable or loop hands out. `from=price.rejected` stays, also if `price` now calls a file without that output.
    Only whether the step still has an `output` line of that name is compared. If one side changes `output most from=b.x` of a container to
    `from=c.x`, a new reader of `most` gets that without a question. `from=n` stays if the `value=` or the type of `var n` changes. If one side
    changes `for-each shop in=shops` to `in=offices`, a new value `from=shop.TillCount` in a step that is in the loop already comes without a
    question. Only a new step in the loop asks
  - How a result is filled other than with `from=` or `value=` in its own line, such as with `add` in a step. The reader of S0-05 does not know a
    result by its name
  - A value over another name, if the way there goes over the item of a loop or the `value=` of a variable. The check follows steps, `into`, and
    what a container hands out
  - `error` in a `catch`. One side adds `value="error.Message"` to a step in it, and the other side moves that step out of the `catch`, or into
    the `finally`, where `error` means nothing. The reader of S0-05 does not know that name, so S1-03 has to teach it
  - C# behind words that the reader does not know as C#, such as `when=`, and names in `.cs`, `.sql` and `.function` files
- **Answering a question.** The result is a file or a list. A question that comes only from the third part is not shown while there
  are others, so answering the first ones can bring new ones.
- **A variable renamed on one side and used in a new line on the other.** A variable has no id, so the rename looks like one that
  went and one that came. The merge asks. The same goes for a `case` with another condition.
- **More than two versions,** Git's merge with several common ancestors, and running it as a merge driver.
- **Blank lines and indentation** are never asked about. If both sides changed the same blank lines, the longer piece stays.
- **A loose comment, which belongs to no step, changed by both.** Both texts are then in the file. The same goes for a step that `/-`
  switches off, if it stays off.
- **A file with two statements on one line, or a block that `/-` switches off inside a statement.** It is refused with its line.
- **A person at work.** Nobody has judged yet if the questions are clear.

## What would change in the design

- [platform-designer.md](../../../docs/platform-designer.md#is-a-comment-safe-enough), "It asks only if both people changed the note, or if one
  changed it and the other deleted the step": say that a wire or a setting can also be what was deleted.
- [platform-proposal.md](../../../docs/platform-proposal.md#the-file-format), "In a nine-case merge test, statement-per-line files conflicted
  twice": on these nine cases Git conflicts in seven and is wrong in one. The cases are not the same ones, so the two counts cannot
  be compared, but the sentence should name its cases or use these.
- The same page, "a clean text merge can still produce a broken graph": that holds, and also for this merge there are pairs of
  changes that no reading of the file finds. So the offer to run the tests after a clean merge should stay.
- Which one a name finds if a variable and a step in one container are called the same, or are the same in C#. The reader takes the
  variable, also for `outer.x`, where a variable cannot be seen from outside. The merge asks, but S1-03 needs a rule.
- A circle over a Stage, where two Data Flows wait for each other, should be a problem of the file. The reader of S0-05 does not see it, so
  this is for S1-03. The merge finds it by itself.
- Two neighbours whose names are the same in C# should be a problem of the file. S0-05 suggests this for S1-03 too.
