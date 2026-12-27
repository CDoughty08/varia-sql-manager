# A graph of 500 steps on one canvas, drawn and edited

This page answers S0-03, which drew the graph, and S0-04, which edits it.

## Question

Can [one canvas](../../../docs/platform-proposal.md#the-canvas) draw steps, containers and Data Flows together, show a
Data Flow [in place and full size](../../../docs/platform-proposal.md#in-place-and-full-size), and pan 500 steps without
dropping a frame? And can people [edit nested containers](../../../docs/platform-containers.md#editing) in it, by mouse
and by keyboard alone?

## Answer

**Change.** One canvas draws all of it. But the design says "A 500-step graph pans without dropping frames", and that
was not met. In 10 of the 41 pans of 500 steps that count, the screen showed a picture for longer than one refresh: once
in five of them, and 2, 10, 25, 33 and 46 times in the others, in 10 seconds. Dragging a step did the same in 2 of 12
runs, with 3 and 4 frames.

The page itself was on time. In those 41 pans it got every one of about 24,560 frames without a gap, and its work took
3.7 ms at most, of the 16.7 ms that there are. The frames were lost between the page and the screen.

**One or two lost frames need not come from the canvas.** A page without any canvas, on which only a small square moves,
lost one or two as well, in 3 of 17 runs. **Why some pans lost 10 to 46 is not known.** The 25 and 33 are from a session
that also asked the graphics card for its times, which may be the cause there. The last session, without that and on a
quieter PC, had no such run. See [Where the frames are lost](#where-the-frames-are-lost).

**Editing works, by mouse and by keyboard.** One list of 21 entries was done twice, once with only the mouse and once with
only keys, and both ended in exactly the same graph. See [Editing](#editing).

## Editing

The list has 13 entries in place, in containers up to six deep, and 8 full size, with the way there and back. It moves
one step, several steps and whole containers in, out and between, joins and deletes wires, and deletes steps and a
container. By mouse that made 20 changes, by keyboard 22, because the keyboard pushes a step to its exact place in more
than one change. Undoing all of them gave back the first graph, and redoing them the last one. Afterwards every step,
wire and container stood on the picture where the graph says.

By keyboard the whole list took 153 keys apart from the words that were typed into the lists. 86 of them walked, and no
step was more than 10 keys away from the one before. The keys reach every one of the 649 steps and containers, also
with the arrows alone.

**Random edits.** 3,300 tries on graphs of 60, 100 and 500 steps made about 1,900 changes, moving things up to six deep.
After each one the graph followed all its rules, and undoing one by one went back through every graph. A second piece of
code, which shares nothing with the edits, worked out what each move did. The warnings said the same in every case.

### What a change does by itself

- **Containers fit themselves** to what is in them, larger and smaller, and push their neighbours right or down.
- **A step for rows outside a Data Flow** gets a new Data Flow around it. Several that move together share it.
- **A drop on a taken place** goes to the nearest free one. Nothing else is tidied up.

### The three warnings

A question opens beside the step before anything changes. The first answer has the focus, so Enter takes it, and Esc
leaves all as it was.

| The move would | First answer |
| --- | --- |
| break a wire | Join it to the edge of the container, or put a Stage in between for rows. What was before and after the step is joined |
| hide a variable | Move the variable out, to the innermost container that all its readers are in |
| change when a step runs | Put it beside the container if that changes nothing, otherwise leave it where it is |

If a move does several of these, the last row counts, and the other answers are one arrow away.

Deleting asks too, and offers to close the gap. A wire that makes no sense is refused with the reason, such as "already
gets its rows from", and where something else would work, that is offered.

### Keys

The design names the arrows, Alt with an arrow, Enter and Esc. This proof picked the others. They are not final. On a Mac
Cmd stands for Ctrl.

| Keys | What they do |
| --- | --- |
| Arrows | Right and Left go along the wires, or to the next one in the line where no wire goes on. Up and Down go to the nearest above and below |
| Shift+arrow | The same, and what was selected stays selected |
| Ctrl+Down, Ctrl+Up | Into a container, out to the one around |
| Page Down, Page Up | The next and the one before in the same container |
| Ctrl+Right, Ctrl+Left | Stand on a wire that leaves or arrives. Up and Down choose another one, Right and Left go to its ends |
| Alt+arrow | Move by 16 points, and over what stands in the way |
| Alt+Shift+Up, Alt+Shift+Down | Move out of the container, or into the nearest one beside it |
| Ctrl+Shift+M | Move to any container, from a list that typing makes shorter |
| Ctrl+Shift+L | Connect to any step or container, from such a list. What cannot be joined says why |
| Delete, Backspace | Delete the wire that is selected, or else the steps |
| Ctrl+Z, Ctrl+Y or Ctrl+Shift+Z | Undo, redo |
| Enter, Esc | Open a container full size, and go back |
| +, -, 0 | Zoom, and show everything |

By mouse a step moves by any point of it and a container by its header. Wires start at the round ends that show under the
pointer. Close to the edge the view follows. Full size, a step that is dropped on a part of the path in the toolbar goes
to that container.

### Limits that this proof chose

- A step takes rows from one wire. An output can feed several
- An empty container is allowed while somebody edits
- If, Switch and their lanes, and Catch and Finally are not in the made-up graph
- Undo keeps 1,000 changes
- Deleting a single wire does not ask, also if a step then starts at another time

## Numbers

Panning 500 steps decides the answer. All other numbers are only written down. Each run takes 10 seconds, starts with a
freshly opened page and has about 599 frames. There were five sessions. The second was made because in the first only 3
of the 5 runs of one pan counted, the third to add the page without the canvas, the last two for the drags.
[RUNS.md](RUNS.md) has every run, also those that do not count.

- **Pan** crosses the graph four times at 100 %. **Pan from afar** does the same at 45 %, the smallest size with all
  texts, where the most is on the screen. **Zoom** goes from the whole graph to 200 % and back, twice.
- **Pan with nothing drawn** is the same pan, but the canvas stays empty. **Drag** carries a step to and fro over a view
  that stands still, and **drag and pan** over the panning graph. A script leads the hand, once per frame.
- **A square** is a run in which only a small square moves. **Over the still graph**, the canvas with 500 steps stays on
  the page and is not drawn again. **Without the canvas**, it is taken off the page first.
- **Page** is when the browser gave the page a frame. **Screen** is when a new picture was reported as shown.
- **Long** counts frames that took longer than one refresh. Times come in steps of 16.7 ms, so the line is at 25 ms.
- **Dropped by the browser**, only in RUNS.md, is how many frames the browser itself reports as dropped.
- **Work** is the time of the processor for one frame in the page, without the graphics card and the rest of the browser.
- **The browser wrote a trace in every run,** also in those with a square. Only the trace says when a picture was shown.
  It may cost frames itself. How many was not measured.

Runs that count. Times in ms: middle / slowest 1% / longest. Sessions 1 and 2 together:

| Steps | Path | Runs | Page | Long | Screen | Long | Runs with a long one on the screen | Longest work |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 500 | a square over the still graph | 10 | 16.7 / 17.0 / 19.6 | 0 | 16.7 / 16.9 / 33.3 | 2 | 2 | |
| 100 | pan | 10 | 16.7 / 17.1 / 17.8 | 0 | 16.7 / 17.1 / 33.2 | 1 | 1 | 1.9 |
| 100 | pan from afar | 9 | 16.7 / 17.1 / 17.7 | 0 | 16.7 / 17.0 / 33.3 | 1 | 1 | 1.2 |
| 100 | zoom | 10 | 16.7 / 17.2 / 33.6 | 2 | 16.7 / 17.2 / 50.0 | 6 | 3 | 3.5 |
| **500** | **pan** | 8 | 16.7 / 17.2 / 17.8 | 0 | 16.7 / 17.2 / 50.0 | **11** | 2 | 3.7 |
| **500** | **pan from afar** | 10 | 16.7 / 17.1 / 17.7 | 0 | 16.7 / 17.4 / 33.4 | **48** | 2 | 3.7 |
| 500 | zoom | 10 | 16.7 / 17.0 / 17.7 | 0 | 16.7 / 17.0 / 33.5 | 8 | 1 | 5.2 |
| 1,000 | pan | 10 | 16.7 / 17.1 / 17.8 | 0 | 16.7 / 17.1 / 33.4 | 7 | 5 | 4.2 |
| 1,000 | pan from afar | 10 | 16.7 / 17.0 / 17.9 | 0 | 16.7 / 17.0 / 33.4 | 1 | 1 | 6.3 |
| 1,000 | zoom | 9 | 16.7 / 17.1 / 18.0 | 0 | 16.7 / 17.2 / 33.5 | 21 | 7 | 5.6 |

Session 3, which was much quieter: only one run was disturbed.

| Steps | Path | Runs | Page | Long | Screen | Long | Runs with a long one on the screen | Longest work |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| none | a square without the canvas | 10 | 16.7 / 17.0 / 17.7 | 0 | 16.7 / 17.0 / 33.4 | 1 | 1 | |
| 500 | a square over the still graph | 5 | 16.7 / 17.0 / 17.2 | 0 | 16.7 / 17.0 / 17.2 | 0 | 0 | |
| 100 | pan | 5 | 16.7 / 17.1 / 17.8 | 0 | 16.7 / 17.1 / 17.7 | 0 | 0 | 1.8 |
| 100 | pan from afar | 5 | 16.7 / 17.1 / 17.5 | 0 | 16.7 / 17.1 / 17.5 | 0 | 0 | 1.3 |
| 100 | zoom | 5 | 16.7 / 17.3 / 17.8 | 0 | 16.7 / 17.3 / 33.3 | 2 | 1 | 2.8 |
| **500** | **pan** | 5 | 16.7 / 17.1 / 17.8 | 0 | 16.7 / 17.1 / 33.3 | **3** | 3 | 3.1 |
| **500** | **pan from afar** | 5 | 16.7 / 17.1 / 17.8 | 0 | 16.7 / 17.1 / 17.7 | **0** | 0 | 3.0 |
| 500 | zoom | 5 | 16.7 / 17.1 / 17.5 | 0 | 16.7 / 17.1 / 33.5 | 3 | 2 | 4.7 |
| 1,000 | pan | 5 | 16.7 / 17.2 / 17.7 | 0 | 16.7 / 17.2 / 17.7 | 0 | 0 | 3.9 |
| 1,000 | pan from afar | 5 | 16.7 / 17.1 / 18.5 | 0 | 16.7 / 17.1 / 33.3 | 2 | 2 | 4.4 |
| 1,000 | zoom | 5 | 16.7 / 17.1 / 17.9 | 0 | 16.7 / 17.1 / 33.4 | 1 | 1 | 4.6 |

Session 4, with the drags. In every frame the page also asked the graphics card how long it had drawn. The PC was busy, so
only 10 of its 75 runs count.

| Steps | Path | Runs | Page | Long | Screen | Long | Runs with a long one on the screen | Longest work |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| none | a square without the canvas | 2 | 16.7 / 17.0 / 17.2 | 0 | 16.7 / 17.0 / 33.4 | 2 | 1 | |
| 500 | pan with nothing drawn | 1 | 16.7 / 16.8 / 16.9 | 0 | 16.7 / 16.8 / 17.0 | 0 | 0 | 1.7 |
| **500** | **pan** | 1 | 16.7 / 17.0 / 17.1 | 0 | 16.7 / 17.0 / 17.1 | **0** | 0 | 3.3 |
| **500** | **pan from afar** | 2 | 16.7 / 16.9 / 17.1 | 0 | 16.7 / 33.4 / 33.6 | **58** | 2 | 3.3 |
| 500 | zoom | 2 | 16.7 / 17.0 / 17.2 | 0 | 16.7 / 17.0 / 17.1 | 0 | 0 | 6.8 |
| **500** | **drag** | 1 | 16.7 / 17.0 / 17.1 | 0 | 16.7 / 17.0 / 17.1 | **0** | 0 | 2.0 |
| **500** | **drag and pan** | 1 | 16.7 / 16.9 / 17.0 | 0 | 16.7 / 17.0 / 33.4 | **4** | 1 | 2.3 |

Session 5, the same without asking the card. 4 of its 39 runs do not count.

| Steps | Path | Runs | Page | Long | Screen | Long | Runs with a long one on the screen | Longest work |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| none | a square without the canvas | 5 | 16.7 / 17.0 / 17.2 | 0 | 16.7 / 17.0 / 33.4 | 1 | 1 | |
| 500 | pan with nothing drawn | 5 | 16.7 / 17.1 / 17.2 | 0 | 16.7 / 17.0 / 17.2 | 0 | 0 | 1.9 |
| **500** | **pan** | 5 | 16.7 / 17.0 / 17.2 | 0 | 16.7 / 17.0 / 33.3 | **1** | 1 | 3.0 |
| **500** | **pan from afar** | 5 | 16.7 / 17.1 / 19.8 | 0 | 16.7 / 17.1 / 19.8 | **0** | 0 | 3.4 |
| 500 | zoom | 5 | 16.7 / 17.0 / 17.3 | 0 | 16.7 / 17.0 / 17.3 | 0 | 0 | 6.4 |
| **500** | **drag** | 5 | 16.7 / 17.0 / 17.1 | 0 | 16.7 / 17.0 / 33.3 | **3** | 1 | 2.6 |
| **500** | **drag and pan** | 5 | 16.7 / 17.0 / 17.8 | 0 | 16.7 / 17.0 / 17.7 | **0** | 0 | 3.6 |

**One change** of the graph, a step that moves by 16 points, takes 0.1 ms to work out, 1.2 ms to draw what differs, which
is 2 pictures, and 2.0 ms for the frame that shows it. The slowest of 40 took 0.5, 3.2 and 4.3 ms. With 1,000 steps it is
0.2, 2.1 and 2.7 ms, and 0.5, 5.5 and 6.7 at most. No container has to be drawn again that looks the same.

### Where the frames are lost

- **One frame often goes at nearly the same moment, with and without the canvas.** Apart from the pans from afar, 40 runs
  of sessions 4 and 5 lost any and have the moments written down, counted or not. In each the first one went 1.6 to 1.9
  seconds after the start. Among them are runs without a canvas and with an empty one, so the canvas is not needed for
  it. What causes it is not known.
- **The long losses came back while the page asked the graphics card for its times.** In session 4 each of the 8 pans
  from afar lost 22 to 33 frames, mostly at the same places of the path. The empty pan lost one at most, so it depends on
  what is drawn. In [tries](RUNS.md#tries) afterwards, two such pans with the question lost 24 and 27, two others with it
  none, and none of the six without it any. So the question seems to be part of the cause, but not all of it. This may
  mean that the picture of the canvas leaves little room at those places. That was not shown, and the sessions with 10
  and 46 did not ask the card.
- **It is not measured how long the card needs for one picture.** Its answers include the time in which it waits for the
  screen.

How it grows: the middle work of a frame in the pan is 0.6 ms for 100 steps, 1.0 ms for 500 and 2.0 ms for 1,000.
Opening takes about 0.07, 0.1 and 0.15 seconds, from the start of the page's code to the first picture, on which some
names may still be missing. Zooming 1,000 steps lost a frame in 8 of 14 runs, which is often enough to suspect the
canvas there.

**Texts come late in a zoom.** A frame makes at most 24 new texts. When a zoom gets close enough to show the texts of
steps, about 600 are missing on this wide screen, and the last one follows after 22 frames, a third of a second. In a
pan none was ever missing, because they are made before they come into view.

### When a run counts

This rule was set before the first run of 10 seconds, after short tries in a small window, and is the same in all
five sessions. It does not look at frame times. A run does not count, and is made again up to four times, if other
programs used more than 25% of the processor in the two seconds before it or during it, or more than 50% in one second
of it, or if the window was not in front all the time, or the screen was locked.

The PC was in use during the first two sessions. In 37 of the 50 runs that do not count in the first three,
another window came to the front, all of them in those two. In the last two, runs only failed to count because other
programs used the processor. Runs that do not count lost frames too, up to 23 in one pan of 500 steps on the screen.
The run with 46 came right after three such runs, but it counts by the rule, so it stays.

Before each session one frame was held up for 100 ms on purpose. The page and the screen both saw it. After a lost frame
the browser often reports each picture twice at the same moment. The tables leave the second report out, RUNS.md does
not. The number of long frames is the same either way.

## By hand: the pan

It drops frames, so this case fails when it is run by hand. In the first session 8 of the 10 pans counted, and 2 of them
lost frames on the screen (1 and 46). In the second all 10 counted, and 2 lost frames (2 and 10). In the third all 10
counted, and 3 lost one frame each. In the fourth only 3 counted, and 2 lost 25 and
33. In the fifth all 10 counted, and 1 lost one frame.

## By hand: the zoom

In each session but the fourth five runs count. In the first none lost a frame. In the second one of the five lost 8 on the
screen. In the third two lost 1 and 2. In the fourth only two counted, and neither they nor the five of the fifth lost any.
There is no limit for it.

## By hand: the drag

It drops frames, so this case fails when it is run by hand. Two runs of the fourth session count, and one of them lost 4
frames on the screen. All 10 of the fifth count. One lost 3, at 1.9, 7.3 and 9.4 seconds, and 9 none. The page got every
frame in time, and its work took 3.6 ms at most.

## Machine and versions

- The PC that the owner picked: Intel Core Ultra 9 285K with 24 cores, 64 GB memory, NVMe SSD, NVIDIA GeForce RTX 5090,
  Windows 11 Pro build 26300. Screen 5120 x 1440 at 60 Hz and 100 %, the window maximized, the canvas 5120 x 1377
- In the workflow: GitHub's `windows-latest`, `ubuntu-24.04` and `macos-latest`, where no frame time decides anything
- Electron 45.3.2 with Chromium 156, PixiJS 8.23.0, Node.js 24

## Run it again

`npm ci` once. Then:

- `node prototypes/varia-system/run.mjs canvas` checks the graph, the edits, the picture, mouse and keys, in a small
  window that needs the front for a few minutes
- `node scripts/machine-lock.mjs exclusive node prototypes/varia-system/run.mjs canvas --by-hand` takes the frame times.
  It needs the screen for 10 to 25 minutes. Leave the PC alone meanwhile. The numbers go to
  `artifacts/varia-proofs/canvas/1/windows/frame-times.json`

## Not tried

- Why the frames were lost between the page and the screen, apart from what stands above, and when the graphics card
  finished each picture
- The same runs without the trace of the browser. The page alone does not know when a picture was shown
- A screen with more than 60 Hz. At 120 Hz a frame has 8.3 ms
- Another PC. On GitHub's Windows machine, which has no graphics card, a frame of the pan took about 17 ms of work, and
  about half of the frames were late
- A pan or a drag by a real hand. Camera and step follow a fixed path
- Dragging in graphs of 100 and 1,000 steps
- **The keys and the trackpad on a Mac.** The script passes on GitHub's Mac, but no person tried it there
- People. Only scripts did these edits, so nobody has said yet whether the keys are easy to learn or the warnings clear
- A screen reader. The page says where the keys are and what is refused, but nobody listened to it
- Full size, a wire by mouse to a step outside. The list by keyboard can do it
- Copying, a graph that another program changes meanwhile, and saving, which are other tasks
- Everything that a run, notes and errors would add to the picture

## What would change in the design

[In place and full size](../../../docs/platform-proposal.md#in-place-and-full-size) says "A 500-step graph pans without
dropping frames." On this PC that did not hold for the screen, and not even a page without a canvas kept it in every
run. It could say what was measured here instead: "While a 500-step graph pans, the page gets every frame in time, and
its own work for it takes less than half of a refresh." The page met that in all 41 pans that count, with 3.7 of 16.7 ms
at most. This sentence promises less: it says nothing about the graphics card, so a picture can still come late to the
screen. Whether every picture is ready in time is not known. The owner decides this.

The same section speaks only of a Data Flow that opens full size, while
[Editing](../../../docs/platform-containers.md#editing) says any container. This proof opens any container.

One thing is left open there. The design does not say what a Data Flow shows full size where a wire comes from outside.
This proof ends the wire beside the steps and writes the name of the other step there.
