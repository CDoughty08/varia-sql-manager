# A graph of 500 steps on one canvas

S0-03 started this page. S0-04 adds the editing by mouse and by keyboard and finishes the answer.

## Question

Can [one canvas](../../../docs/platform-proposal.md#the-canvas) draw steps, containers and Data Flows together, show a
Data Flow [in place and full size](../../../docs/platform-proposal.md#in-place-and-full-size), and pan 500 steps without
dropping a frame?

## Answer

**Change.** One canvas draws all of it. But the design says "A 500-step graph pans without dropping frames", and that
was not met. In 7 of the 28 pans of 500 steps that count, the screen showed a picture for longer than one refresh: once
in four of them, and 2, 10 and 46 times in the others, in 10 seconds.

The page itself was on time. In those 28 pans it got every one of 16,772 frames without a gap, and its work took 3.7 ms
at most, of the 16.7 ms that there are. The frames were lost between the page and the screen. What happens there was not
measured, also not when the graphics card finished a picture.

**A single lost frame need not come from the canvas.** A page without any canvas, on which only a small square moves,
lost one too, in 1 of 10 runs. **Where the 10 and the 46 come from is not known.** No page with only a moving square
lost more than one, so the canvas may be the cause. So these numbers do not show that one canvas is always fast enough
for the screen.

## Numbers

Panning 500 steps decides the answer. All other numbers are only written down. Each run takes 10 seconds, starts with a
freshly opened page and has about 599 frames. There were three sessions. The second was made because in the first only 3
of the 5 runs of one pan counted, the third to add the page without the canvas. [RUNS.md](RUNS.md) has every run, 206 in
all, also the 50 that do not count.

- **Pan** crosses the graph four times at 100 %. **Pan from afar** does the same at 45 %, the smallest size with all
  texts, where the most is on the screen. **Zoom** goes from the whole graph to 200 % and back, twice.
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

How it grows: the middle work of a frame in the pan is 0.6 ms for 100 steps, 1.0 ms for 500 and 2.0 ms for 1,000.
Opening takes about 0.07, 0.1 and 0.15 seconds, from the start of the page's code to the first picture, on which some
names may still be missing. Zooming 1,000 steps lost a frame in 8 of 14 runs, which is often enough to suspect the
canvas there.

**Texts come late in a zoom.** A frame makes at most 24 new texts. When a zoom gets close enough to show the texts of
steps, about 600 are missing on this wide screen, and the last one follows after 22 frames, a third of a second. In a
pan none was ever missing, because they are made before they come into view.

### When a run counts

This rule was set before the first run of 10 seconds, after short tries in a small window, and is the same in all
sessions. It does not look at frame times. A run does not count, and is made again up to four times, if other programs
used more than 25% of the processor in the two seconds before it or during it, or more than 50% in one second of it, or
if the window was not in front all the time, or the screen was locked.

The PC was in use during the first two sessions. In 37 of the 50 runs that do not count, another window came to the
front, all of them in those two. Runs that do not count lost frames too, up to 23 in one pan of 500 steps on the screen.
The run with 46 came right after three such runs, but it counts by the rule, so it stays.

Before each session one frame was held up for 100 ms on purpose. The page and the screen both saw it. After a lost frame
the browser often reports each picture twice at the same moment. The tables leave the second report out, RUNS.md does
not. The number of long frames is the same either way.

## By hand: the pan

It drops frames, so this case fails when it is run by hand. In the first session 8 of the 10 pans counted, and 2 of them
lost frames on the screen (1 and 46). In the second all 10 counted, and 2 lost frames (2 and 10). In the third all 10
counted, and 3 lost one frame each.

## By hand: the zoom

Five runs that count in each session. In the first none lost a frame. In the second one of the five lost 8 on the
screen. In the third two lost 1 and 2. There is no limit for it.

## Machine and versions

- The PC that the owner picked: Intel Core Ultra 9 285K with 24 cores, 64 GB memory, NVMe SSD, NVIDIA GeForce RTX 5090,
  Windows 11 Pro build 26300. Screen 5120 x 1440 at 60 Hz and 100 %, the window maximized, the canvas 5120 x 1377
- In the workflow: GitHub's `windows-latest`, `ubuntu-24.04` and `macos-latest`, where no frame time decides anything
- Electron 45.3.2 with Chromium 156, PixiJS 8.23.0, Node.js 24

## Run it again

`npm ci` once. Then:

- `node prototypes/varia-system/run.mjs canvas` checks the graph, the picture, mouse and keys, in a small window
- `node scripts/machine-lock.mjs exclusive node prototypes/varia-system/run.mjs canvas --by-hand` takes the frame times.
  It needs the screen for 15 to 25 minutes. Leave the PC alone meanwhile. The numbers go to
  `artifacts/varia-proofs/canvas/1/windows/frame-times.json`

## Not tried

- Why the frames were lost between the page and the screen, and when the graphics card finished each picture
- The same runs without the trace of the browser. The page alone does not know when a picture was shown
- A screen with more than 60 Hz. At 120 Hz a frame has 8.3 ms
- Another PC. On GitHub's Windows machine, which has no graphics card, a frame of the pan took about 17 ms of work, and
  about half of the frames were late
- A pan by a real hand. The camera follows a fixed path
- Changing the graph, which is S0-04. Each container has its own pictures, so a change should only draw those again
- Everything that a run, notes and errors would add to the picture

## What would change in the design

[In place and full size](../../../docs/platform-proposal.md#in-place-and-full-size) says "A 500-step graph pans without
dropping frames." On this PC that did not hold for the screen, and not even a page without a canvas kept it in every
run. It could say what was measured here instead: "While a 500-step graph pans, the page gets every frame in time, and
its own work for it takes less than half of a refresh." The page met that in all 28 pans that count, with 3.7 of 16.7 ms
at most. This sentence promises less: it says nothing about the graphics card, so a picture can still come late to the
screen. Whether every picture is ready in time is not known. The owner decides this.

One thing is left open there. The design does not say what a Data Flow shows full size where a wire comes from outside.
This proof ends the wire beside the steps and writes the name of the other step there.
