# Drawing a Function and reading its C#

## Question

Can somebody draw a Function with a loop and a branch from nothing, by mouse and by keyboard, and does the drawing give C#
that is readable, compiles and computes the right result? The Function is *price-line* from
[What it looks like](../../../docs/platform-functions.md#what-it-looks-like). Its [loop and branch are
containers](../../../docs/platform-functions.md#containers).

## Answer

**Keep.** A script draws price-line from an empty canvas by mouse, and once more with keys only. Both drawings have the same
nodes, fields and wires, and give the same C#, byte for byte. It compiles without a warning and gives the ten results that
were worked out by hand. All 5 white wires and all 5 value wires could be drawn both ways, and in the picture no wire
runs through a node, and no two wires cross or run along each other.

Two things are left to a person, in S0-23: whether the drawing is easy to follow, and whether the C# reads well.

| | |
| --- | --- |
| [price-line/drawing.png](price-line/drawing.png) | The drawing, as the mouse left it |
| [price-line/editor.png](price-line/editor.png) | The whole page, with the fields, the problems and the C# |
| [price-line/PriceLine.cs](price-line/PriceLine.cs) | The C#, exactly as it was written |

## What was hard to draw

1. **No wire shows who reads a variable.** *running* gets a value in two nodes and is read in two, and only its name in the
   C# of these nodes says so. A first try with an output on the variable was given up: the wire would look as
   if it carried the first value, although the loop changes it. So only the white wires say which value a node gets.
2. **One value can come in two ways.** *IsValid* comes to the If by a wire, *discount.Rate* is typed in the Set, because a sum
   stays one line of C#. So the value wires do not show everything that a node reads.
3. **A value from the start that is used at the end needs a long wire.** The one of *TaxRate* goes down and all the way under
   the loop. Typing `line.TaxRate` would be shorter. Which of the two is better is not decided by the design.
4. **The canvas proof's way for a wire was not enough.** Here wires for values cross the edges of containers, and a node has
   several of them. They needed code that looks for a way around nodes and other wires. One pass was not enough:
   the wires of *DiscountCodes* and *TaxRate* crossed twice, so now each wire looks again when all of them are there.
5. **What runs first in an If has no node to start from.** A short white line from its edge shows it. Nobody draws that
   line. A loop has a node for it, *Each discount*, which also gives the item.
6. **By keyboard a node jumps over its neighbour.** Alt and an arrow move it by 16 points, or over all of what stands in the
   way, as in the canvas proof. Beside a wide loop one key goes past the wanted place and the next one back again. The
   first script never got TaxRules.Net to its place under the loop that way. Now it goes down first and then sideways.
7. **Many small steps.** The mouse needed 44 changes, the keyboard 82. The keyboard needs more because each press of
   Alt and an arrow is one. The four columns that come in take as much typing as the whole order.

## Numbers

None of these is a time. They were the same in every run on this PC.

| | By mouse | By keyboard |
| --- | --- | --- |
| Changes, which undo takes back one by one | 44 | 82 |
| Presses of the button | 111 | none |
| Keys, without the letters of names and C# | none | 132 |

The mouse script types letters into the fields too, but uses no other key. Before each step it puts the view where the step
is, and those ways are not counted. Neither script saw the drawing or had to think, so a person needs more.

- **Ten rows.** All ten are right, and the result *priced* is 10. [rows.json](rows.json) shows how each was worked out. They
  cover no code, two codes, the same code twice, a code that is not valid any more, one that does not exist, a half above 0
  and one below it, a quantity of 0 and one below 0
- **Three wrong drawings compile too, and the rows find them.** Without the If, rows 4 and 10 are wrong. With the loop last,
  rows 2, 3, 5 and 10 are. With the count in the loop, *priced* is 8
- **Each of the 10 wires was removed, one at a time.** Every time the node that it led to had a problem, and there was no C#.
  The page shows it too, tried with the wire to *NetAmount* by mouse and by keyboard
- **Removing a column takes its wire along,** and the node that lost it has a problem
- **1,801 random changes** always left a drawing that follows the rules, and undo went back through all of them. 187 of the
  drawings were whole, with 42 different C# texts. All were compiled. Every message of the compiler, such as one for a
  variable that does not exist, led to a node
- **Names that the C# needs itself.** A column called *Line* or *ToString*, or a Function called *Sum*, gives C# that does not
  compile, although no node is wrong. The page refuses such names. 34 names were tried for a column that comes in, for one
  that goes out and for the Function, and the C# of every one that the page takes compiles
- **From the C# back to the drawing.** Each place where a debugger can stop in price-line leads to a node, except the braces
  and the line for Stop. Each node has such a place

## Machine and versions

- Intel Core Ultra 9 285K, 64 GB memory, NVMe SSD, Windows 11 Pro build 26300
- .NET 11.0.0 with SDK 11.0.100, Electron 45.3.2, PixiJS 8.23.0, Vite 8.3.8, Microsoft.CodeAnalysis.CSharp.Workspaces 5.0.0
- The workflow runs the same on GitHub's `windows-latest`, `ubuntu-24.04` and `macos-latest`

## Run it again

`npm ci` once. Then:

- `node prototypes/varia-system/run.mjs function-editor` runs everything. A window is there for about 20 seconds. It does not
  take the keys away, but it must not be minimized or on a locked screen
- `node prototypes/varia-system/function-editor/open.mjs` opens the empty page, to draw by hand

| To do this | By mouse | By keyboard |
| --- | --- | --- |
| Add a node | Double-click a free place | Ctrl+Shift+A behind the selected node, Ctrl+Shift+I into the selected container |
| Fill it in | Click it, then the fields on the right | F2, then Tab. Enter goes back |
| Join | Drag from an output to an input | Ctrl+Shift+L, then choose the output and the input |
| Go around, move, delete, undo | As in [the canvas proof](../canvas/ANSWER.md#keys) | The same |

On a Mac Cmd stands for Ctrl. The keys are not final.

### How it is made

- The model, the rules of containers, the walk by keys, the questions and undo are imported from the canvas proof. Three of
  its files are here as changed copies: `FunctionCanvas.ts` for nodes with several inputs and outputs, `scene.ts` for the
  ways of the wires, and `editing.ts` for the new kinds of wires and the fields
- `write.ts` writes the C#. It uses the wires, the containers and what was typed, and never where a node stands
- *Discounts* and *TaxRules* are made up, in `library/Library.cs`. `library.ts` tells the page about them by hand

## Not tried

- **People.** Only scripts drew it. Nobody has said yet whether it is easy to learn or to read
- **A larger Function.** price-line has 10 nodes. How the wires look with 50, or in loops inside loops, is not known
- **The C# that somebody types is not checked on the page.** A name that does not exist is found only by the compiler. The
  test shows that the message leads to the node, but the page does not run a compiler. It also does not see a change that is
  hidden in typed C#, such as `running++`. Only a *Set* counts as a change
- Reading and writing `.function` files, Remember, cleanup, parallel work, events, dry run, own types, awaits, named exits,
  recursion, For, While, Switch and Sequence
- Methods that do something, such as a call to a server. Both here only compute, so neither has a white wire
- Pausing in it, which is [another proof](../debug-nodes/ANSWER.md)
- A real hand at the mouse, the keys on a Mac by a person, and a screen reader

## What would change in the design

Nothing has to. [What it looks like](../../../docs/platform-functions.md#what-it-looks-like) says "coloured data wires carry
values". It could add: "A variable is read by its name and has no wire, because its value depends on the order." Without
that, a reader may expect a wire for each value.

Two things are open there, and this proof chose for itself:

- **The type of a variable.** The file says only `var running`. The drawing needs the type for the colour and for the rounding
  that follows, so here it is a field of the node. Rune could take it from the compiler
- **A node that only computes and has two readers.** As the
  [design says](../../../docs/platform-functions.md#compared-with-unreal-blueprints), it runs once before the first one. If a
  variable could change in between, the page asks for a second node, also if the variable comes in through other nodes that
  only compute. The file has no place for a value with two readers, so it would have to become a variable there
