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
- A circle, a wire that joins no neighbours, a container put into itself by two moves, and every other problem that the reader
  knows and neither side had
- A step that no longer waits for another one, or no longer for its success, although nobody took exactly that away. `c` waits for `a`
  by its own wire and through `b`, one side takes the first way away and the other side the second. The check merges what each two steps
  have to do with each other, over all wires and containers, and the file may not let a step wait for less
- A step that still waits for another one, although a side took that away. One side cuts the wire from `publish` to `history`, and the
  other side puts `history` into a new container, which takes the wire along, or puts a step between the two. The old line is gone on
  both sides and the new one is only in one, so no line shows it
- A step that runs where neither side let it run. `log-error` runs after a failure of `load`, and `alarm` after `log-error`. If one side
  lets `log-error` run always, `alarm` would run after every good load. The check [plays all four files through](library/RunTable.cs), once
  without a failure and once with each step failing. Without a failure, it also asks if a step is left out that both sides let run
- A step that is left out after a failure, although a side let it run behind the step that failed. `alarm` runs if `load` fails, one side
  lets it wait for the success of `log` too, and the other side lets `log` run only after the success of `load`. Then no `alarm` would
  come. The same goes for a new `alarm` behind a container that gets a `catch`, and for a cleanup with `on=any` behind a step that the
  failure blocks now
- A step that is not in the transaction, loop, condition or lane that one side made around it, because the other side had put it
  somewhere else, and the other way round. What stands around each step is compared piece by piece
- A value that comes from another place now, although its name still stands for the same step or variable. A step that is in a new loop
  has a value for each item. A variable holds what the last step before put into it with `into`, so the check compares which steps can
  fill it before the reader, on which condition, and in which order
- A step or setting that `/-` switched off, if one side switches it on and the other changes something in it. The file would have it twice
- Another order of cases, or of settings with one word such as `column`, than either side wrote
- A comment that would be lost

### When it asks although the lines do not touch

- One side changes what a step runs (`tool=`, `call=`), and the other side a setting of it. The same goes for `format csv` and
  what is in its block
- Both take the same setting away, and one or both put another one there: `table` for `query` here, `procedure` there
- One side wraps two steps, and the other adds one between them. It goes inside without a question only if the new container is a
  plain `sequence`. In a loop, or a sequence with a setting such as `one-transaction`, its author would get something else than he saw
- One side changes how a container runs (its list or condition, a transaction, a retry, a `catch`), or puts it into a loop or a lane, or
  takes it out of one, and the other side puts a step into it. A `finally` only adds steps behind the others, so it does not count. What
  the graph itself says for all its steps does not count either
- One side makes a loop or a transaction of a container, or gives it a `catch`, and the other side takes a step out of it. If the
  transaction is what one side takes away, nothing is asked
- One side takes a wire away, and the other side adds a step behind it that would have waited over that wire
- One side takes a wire away, and the other side adds another way for the same wait, also if he did not think of the first one. The file
  cannot say what he had in mind
- Each side gives a step a source, `query`, `table` or `procedure`, where it had none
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
- 208 single cases for the questions above, for indentation, line ends, and for files that cannot be read
- 200,000 small graphs with random edits on both sides. 169,086 gave a file and 30,914 gave questions, 10,138 of these only because the
  third part found that the two versions do not fit together. No file had a lost or doubled id, a broken wire that neither side had, a
  name with another meaning, a value from another place, a step that waits for less or still waits as above, one that runs where nobody let it run, one that
  is left out after a failure as above, or one that is not in the loop, transaction or lane that a side made around it. With the sides
  swapped, the bytes and the questions were the same. The workflow runs the first 6,000 of them
- 200 random pairs of edits on the graph of 60 steps, for what the small graphs do not have, such as raw strings: 181 files and 19 with questions
- Beside Git, 2,053 random pairs in which both sides changed the graph. The same oracle judged both:

| | This merge: right file | This merge: asks | This merge: wrong file |
| --- | --- | --- | --- |
| Git: right file | 1,174 | 10 | 0 |
| Git: asks | 407 | 337 | 0 |
| Git: wrong file | 11 | 114 | 0 |

So Git gave a wrong file without a word in 125 of 2,053, about 6 in 100. In 10 this merge asks although
the file of Git is right. The random edits are not like the work of people, so the shares say nothing about real files.

An oracle in the tests judges the random files. It reads the text by itself, line by line, and has its own rules for names,
wires and notes. It shares no code with the merge or the reader. It says if a file is right, but not if a question was needed.
For that there are only the single cases and the comparison with Git. The long runs found
faults in both. Where the merged file was right, the oracle or the way of making the edits was corrected. Where it was not, the merge
was. These 200,000 passed at once, half with the seeds from 0, on which earlier versions were corrected too, and half with the seeds
from 90,000,000, which were not used before. Before that, 400,000 and then twice 200,000 graphs had passed with the rules of their time. The oracle finds only what
it compares: it did not look at waiting, at what a step stands in, at a closing line that a rename leaves behind, at where a value
comes from, at what is taken out of a deleted step, at which steps run or are left out after a failure, or at a wait that a side took away, until a
review found faults there. The edits do not write the same `var` line twice into one block, because the oracle cannot tell the two
apart. A single case has that.

To see whether the tests notice a fault, faults were put in by hand, one at a time, whenever a part was new: 22 into the first version, 20
into waiting, containers, sources and closing lines, 21 into where a value comes from, names of containers, indentation and changed
lines, and 13 into what is taken out of a deleted step, the order of the steps that fill a variable, and indentation. All are noticed, the
last 13 by the cases that are written down. Four of these 13 were noticed only after a case was added for each. Then 26 more were put into
which steps run, what stands around a step, lanes, and settings that `/-` switches off. The written cases notice 24 of them, five only
after a case was added for each, and the random graphs of the workflow notice the other two. The next 7 went into steps that are left out
after a failure, and into the rule that one failure of several is enough. The written cases notice all 7, one only after a case was added.
The last 8 went into waits that a side took away, with the same result.

Time, only to show the size, with other work on the PC: a merge of the sample of 60 steps takes 45 ms in the middle, and
the longest of 200 took 179 ms. It grows faster than the graph. One merge of a chain of small steps took 0.3 s for 300 steps, 3.8 s for
1,000 and 16.4 s for 2,000. Nothing was done about that, so a merge of very large graphs needs work before it is used.

## Machine and versions

- Times and the runs by hand: Intel Core Ultra 9 285K, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300, .NET SDK 11.0.100,
  Git 2.52.0
- In the workflow: GitHub's `windows-latest`, `ubuntu-24.04` and `macos-latest`, .NET SDK 11.0.1xx, and the Git that is there
- The table is the same with Git's `--diff-algorithm=histogram`, which a merge of branches uses. No packages

## Run it again

```sh
node prototypes/varia-system/run.mjs graph-merge
```

In this folder, `dotnet run --configuration Release --project tests --` and then `table` for the table with the questions,
`random 100000 <first seed>` for more graphs, `git 3000` for the comparison with Git, `timing`, or `files <base> <yours> <theirs>` to merge three files.

## Not tried

- **What the file does not say.** These come out without a question, and only a test or a person can notice them:
  - Two settings of one step that only fit together, such as a new `@name` in a `query` and the `bind` for it that the other side
    removes. The merge does not read SQL
  - A variable that is changed in another way than with `into`, such as in C#
  - A step with `into` that comes into a loop in which steps may not change outer variables. Only the compiler will know that rule
  - A step that waits for more than before, because each side added a wire, to this step or to one before it. It can then also be skipped
    more often when a step fails that it had nothing to do with. If a side took that wait away, it asks. `c` is a new cleanup behind `b` with `on=any`, and the other side puts `b`
    behind `a`. If `a` fails, `b` is blocked, and `c` too. Neither side let `c` run behind `a`. Without *Keep going*, the design does not
    promise that `c` starts after that failure, and asking here would also ask each time that one side puts a step between two others and
    the other side adds one behind them
  - What runs when two steps fail in one run, or after an `End` step or a *Break*. The check lets one step fail at a time, and takes every
    `if`, `case` and loop as run
  - Settings that exclude each other, other than the three sources. The merge has no list of the settings of each tool
  - A container and a step in it that only fit together. One side makes a `sequence` one transaction, and the other side changes a wire in it
    to `on=failure`, which the design refuses there, or gives a step in it another connection, so that it is not in the transaction. Only the
    compiler will know these rules
  - What a changed step, variable or loop hands out. `from=price.rejected` stays, also if `price` now calls something without that output.
    `from=n` stays if the `value=` or the type of `var n` changes. If one side changes `for-each shop in=shops` to `in=offices`, a new value
    `from=shop.TillCount` in a step that is in the loop already comes without a question. Only a new step in the loop asks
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
- Two neighbours whose names are the same in C# should be a problem of the file. S0-05 suggests this for S1-03 too.
