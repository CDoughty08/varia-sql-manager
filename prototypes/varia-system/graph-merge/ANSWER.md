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
- Another order of cases, or of settings with one word such as `column`, than either side wrote
- A comment that would be lost

### When it asks although the lines do not touch

- One side changes what a step runs (`tool=`, `call=`), and the other side a setting of it. The same goes for `format csv` and
  what is in its block
- Both take the same setting away, and one or both put another one there: `table` for `query` here, `procedure` there
- One side wraps two steps, and the other adds one between them. It goes inside without a question only if the new container is a
  plain `sequence`. In a loop, or a sequence with a setting such as `one-transaction`, its author would get something else than he saw
- One side changes how a container runs (its list or condition, a transaction, a retry), or puts it into a loop or a lane, or takes it
  out of one, and the other side puts a step into it
- One side takes a wire away, and the other side adds a step behind it that would have waited over that wire
- Each side gives a step a source, `query`, `table` or `procedure`, where it had none
- One side deletes a step or container, and the other changed or added something in it

About a note it asks only if both changed it, or if one changed it and the other took away what it stands on. That can be a step, and also a
wire or a setting, because these can have a note too.

If two versions cannot both be read, or a step has no id, or two have one id, the merge names the file and the problem, and stops.

## Numbers

These decide the answer. They are counts, so they do not depend on the machine:

- 12 cases, each in four forms of the file (LF, CRLF, both with a byte order mark), each also with the sides swapped, and each in Git
- 84 single cases for the questions above, for indentation, line ends, and for files that cannot be read
- 200,000 small graphs with random edits on both sides, 6,000 of them in the workflow. 174,441 gave a file and 25,559 gave questions,
  8,083 of these only because the third part found that the two versions do not fit together. No file had a lost or doubled id, a
  broken wire that neither side had, a name with another meaning, or a step that waits for less. With the sides swapped, the bytes and the questions were the same
- 200 random pairs of edits on the graph of 60 steps, for what the small graphs do not have, such as raw strings: 186 files and 14 with questions
- Beside Git, 2,034 random pairs in which both sides changed the graph. The same oracle judged both:

| | This merge: right file | This merge: asks | This merge: wrong file |
| --- | --- | --- | --- |
| Git: right file | 1,177 | 8 | 0 |
| Git: asks | 435 | 317 | 0 |
| Git: wrong file | 22 | 75 | 0 |

So Git gave a wrong file without a word in 97 of 2,034, about 5 in 100. In 8 this merge asks although
the file of Git is right. The random edits are not like the work of people, so the shares say nothing about real files.

An oracle in the tests judges the random files. It reads the text by itself, line by line, and has its own rules for names,
wires and notes. It shares no code with the merge or the reader. It says if a file is right, but not if a question was needed.
For that there are only the single cases and the comparison with Git. The long runs found
faults in both. Where the merged file was right, the oracle or the way of making the edits was corrected. Where it was not, the merge
was. The first 100,000 graphs were run until they passed. The second 100,000, with other seeds, passed at once. The oracle finds only what
it compares: it did not look at waiting, at what a step stands in, or at a closing line that a rename leaves behind, until a review found
faults there. The edits do not write the same `var` line twice into one block, because the oracle cannot tell the two
apart. A single case has that.

To see whether the tests notice a fault, 20 were put by hand into the parts that decide about waiting, containers, sources and
closing lines, one at a time. All 20 are noticed: 19 by the cases that are written down, and one only by the random graphs. Before that, 22 were put into the rest, and all were noticed too.

Time, only to show the size, with other work on the PC: a merge of the sample of 60 steps takes 39 ms in the middle, and
the longest of 200 took 457 ms. It grows faster than the graph. One merge of a chain of small steps took 0.3 s for 300 steps, 2.7 s for
1,000 and 11.3 s for 2,000. Nothing was done about that, so a merge of very large graphs needs work before it is used.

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
`random 100000` for more graphs, `git 3000` for the comparison with Git, `timing`, or `files <base> <yours> <theirs>` to merge three files.

## Not tried

- **What the file does not say.** These come out without a question, and only a test or a person can notice them:
  - Two settings of one step that only fit together, such as a new `@name` in a `query` and the `bind` for it that the other side
    removes. The merge does not read SQL
  - The order in which a variable is written with `into` and read, if no wire ever said it
  - A step that waits for more than before, because each side added a wire. It can then also be skipped more often
  - Settings that exclude each other, other than the three sources. The merge has no list of the settings of each tool
  - What a changed step hands out: `from=price.rejected` stays, also if `price` now calls something without that output
  - C# behind words that the reader does not know as C#, such as `when=`, and names in `.cs`, `.sql` and `.function` files
- **Answering a question.** The result is a file or a list. A question that comes only from the third part is not shown while there
  are others, so answering the first ones can bring new ones.
- **A variable renamed on one side and used in a new line on the other.** A variable has no id, so the rename looks like one that
  went and one that came. The merge asks. The same goes for a `case` with another condition.
- **More than two versions,** Git's merge with several common ancestors, and running it as a merge driver.
- **Blank lines and indentation** are never asked about. If both sides changed the same blank lines, the longer piece stays.
- **A loose comment, which belongs to no step, changed by both.** Both texts are then in the file.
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
