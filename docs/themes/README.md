# Color themes

Varia ships two themes, **Varia Dark** (the default) and **Varia Light**, and can follow the operating system. Both use
graphite neutrals and one iris accent; in the workbench chrome, red, amber, and green are kept for state. SQL syntax
colors, chart series, and the connection colors you choose are separate sets. Custom themes are small JSON files that
override a named palette, individual color keys, and SQL syntax colors on top of the built-in theme of their type. Key
names follow VS Code wherever the concept matches, and palette references work like opencode's.

- [`tokens.md`](tokens.md) lists every palette slot, color key, and SQL scope with its default in both themes.
- [`metrics.md`](metrics.md) lists the type scale, spacing, radii, shadows, motion and bar heights, which themes do not set.
- [`varia-theme.schema.json`](varia-theme.schema.json) is the JSON Schema; editors that understand `$schema` complete and check keys.
- [`examples/`](examples) holds [`harbor.json`](examples/harbor.json), a dual theme using every feature, and
  [`amber-accent.json`](examples/amber-accent.json), the smallest useful theme.

The generated files come from `src/shared/theme/`; do not edit them by hand (see [For contributors](#for-contributors)).

## Choosing a theme

**View ▸ Theme** holds every theme command. On Windows and Linux, open it from the title-bar **View** menu (**Alt+V**); on
macOS, from the menu bar. The command palette (**F1**) has them too, as **Preferences: Color Theme…**, **Preferences: Create
Custom Theme…**, **Preferences: Open Themes Folder**, and **Preferences: Reload Themes**.
**Tools ▸ Options ▸ Environment ▸ General** has **Create Custom Theme…** and **Open Themes Folder** as buttons too. There,
Create Custom Theme starts from the saved theme, not a Mode or palette still unapplied in Options: apply first to start from
that one.

| Item | Effect |
| --- | --- |
| **Color Theme…** | A searchable list of the modes and every theme. Each row previews live as it becomes active; Enter chooses it as the menu would, and Escape or clicking elsewhere puts the current theme back. A preview is never saved. |
| **Dark**, **Light**, **Follow System** | The mode. Dark is the default. Native menus follow the mode too; system dialogs such as file pickers follow it on macOS and keep the system appearance on Windows and Linux. |
| **Dark Theme ▸**, **Light Theme ▸** | The theme used in each mode. Choosing from the list opposite a fixed mode switches the mode as well. |
| **Create Custom Theme…** | Writes a starter theme seeded with the current accent colors, selects it, and shows it in the file manager. |
| **Open Themes Folder** | Opens the themes folder, creating it if needed. |
| **Reload Themes** | Reads the folder again. Edits to theme files apply only after a reload. |

Switching applies immediately: queries, undo history, connections, and the panel layout are untouched. The choice is
saved in `appearance.json` in the user-data directory. A dual theme appears in both lists, and choosing it fills both.

If Options is open, choosing **Dark**, **Light** or **Follow System** from **View ▸ Theme** ends the mode preview
and selects that mode in Options, even if you choose the mode already marked in the menu. Both custom palette choices
and your other Options edits stay pending. **Apply** saves those edits. **Cancel** lets you discard them and keeps
the mode you chose in the menu.

### Follow System on Linux

Follow System uses the light or dark preference that Chromium reads from the desktop: the XDG desktop portal's
color-scheme setting where a portal provides it, otherwise a dark GTK theme. A desktop that reports no preference (a bare
X server, for example) counts as light. Varia switches as soon as the desktop announces a change.

## Where themes live

Theme files go in the `themes` folder of Varia's user-data directory. **Open Themes Folder** takes you there; the usual
locations are:

| OS | Folder |
| --- | --- |
| Windows | `%APPDATA%\varia-sql-manager\themes` |
| macOS | `~/Library/Application Support/varia-sql-manager/themes` |
| Linux | `~/.config/varia-sql-manager/themes` |

- The file name is the theme's id: 1–48 letters, digits, `-` or `_`, ending in `.json`. Ids ignore case, so `Ocean.json`
  and `ocean.json` collide and neither loads. Names starting with `varia-` are reserved for the built-in themes.
- Varia only reads theme files. It never rewrites, renames, or moves them, and it does not follow symbolic links: a link
  (or a folder) with a theme's name is listed as an invalid theme, so copy the theme file itself into the folder.
- **Open Themes Folder** and **Create Custom Theme…** also write `varia-theme.schema.json` into the folder, so a theme
  with `"$schema": "./varia-theme.schema.json"` gets completion offline. The examples use that path, which resolves once a
  file is copied into the folder.

## Quick start

1. Choose **View ▸ Theme ▸ Create Custom Theme…**. Varia writes `custom-theme.json` (or `custom-theme-2.json`, and so
   on) and selects it.
2. Edit the file. For example, change `"accent"`, which the primary button, active tabs, and selected indicators
   follow, and `"focus"` for the focus rings (or set it to `"$accent"`).
3. Choose **View ▸ Theme ▸ Reload Themes**.

This is the whole of [`amber-accent.json`](examples/amber-accent.json):

```json
{ "$schema": "./varia-theme.schema.json", "kind": "varia-color-theme", "version": 1, "name": "Varia Dark (Amber)", "type": "dark",
  "palette": { "accent": "#ffb000", "accentHover": "#ffc54d", "focus": "$accent" } }
```

## File format (version 1)

A theme is a UTF-8 JSON object (a byte-order mark is allowed; comments and trailing commas are not).

| Field | Required | Content |
| --- | --- | --- |
| `kind` | yes | `"varia-color-theme"`. VS Code theme files are not supported yet. |
| `version` | yes | `1`. |
| `name` | yes | Shown in the menu; 1–64 characters. |
| `type` | yes | `"dark"` or `"light"` for one variant, or `"dual"` for both. |
| `description`, `author` | no | Up to 512 and 128 characters. |
| `palette` | no | Palette slots to override or add. |
| `colors` | no | Individual color keys. |
| `tokenColors` | no | SQL syntax rules. |
| `$schema` | no | Ignored by Varia; for editors. |

Any other field is ignored with a warning.

### Layers

A theme is applied on top of the built-in theme of its type: Varia Dark for `dark`, Varia Light for `light`, and both for
`dual`. For each color key Varia uses, in order:

1. the theme's `colors` entry for that key;
2. the key's default, which names a palette slot (or another key) and is evaluated against the built-in palette with the
   theme's `palette` on top.

Because every key defaults to a slot, overriding one slot recolors everything that uses it. Overriding `accent` changes
`button.background`, `tab.activeBorderTop`, `panelTitle.activeBorder`, and every other key that defaults to `$accent`.
The accent's companions are slots of their own: `textAccent` (selected labels and the status bar text while a query
runs), `accentSurface` (that status bar tint and the active connection row) and the `selection` slots stay iris until a
theme sets them, as `harbor.json` does for its teal.

### Values

| Value | Meaning |
| --- | --- |
| `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa` | A hex color; alpha is optional. |
| `$slot` | A palette slot, built-in or your own. |
| `$slot/pct` | That slot with its opacity multiplied by `pct` percent (0–100), as in `$accent/20`. |
| `{ "dark": …, "light": … }` | **Dual themes only:** a value per variant. A variant you leave out keeps the default. |

Nothing else is accepted: no color names, `rgb()`, `hsl()`, `var()`, or surrounding spaces. Values are at most 40
characters.

### Palette

The built-in slots, with both built-in values, are listed in [`tokens.md`](tokens.md). Slots group
the colors that belong together: surfaces (`canvas`, `panel`, `sideBar`, `chrome`, `raised`, `overlay`, `input`),
interaction (`hover`, `active`, `selection`, `selectionStrong`), text tiers (`text` down to `textMuted`), borders,
accents, status colors (with `successText`, the success color for text on tinted fills such as success pills), glyphs, the six connection colors, five chart series colors (`chart1` to `chart5`, a categorical
set checked for color-vision deficiencies, used only inside charts), and the SQL syntax colors (`syntaxKeyword` and so on).

You can add your own slots, named like `nord0` (a lowercase letter, then up to 31 letters and digits), and refer to them
from other slots, `colors`, and `tokenColors`. A slot may refer to another slot. A chain of more than four references, or a
cycle, is reported; a built-in slot then keeps its built-in value, and a slot of your own is dropped.

### Colors

Every colour key is listed in [`tokens.md`](tokens.md) by area: title bar and menus, buttons and inputs,
Object Explorer, the dock, query tabs, the editor, the output panel and results grid, the status bar, banners and
dialogs, notifications, status pills, chips, live views and tiles, connection colors, and charts. Keys marked (VS Code)
mean the same as in VS Code; the rest are Varia's own. Some keys are reserved for upcoming features: they resolve now and
take effect when those features ship.

The `charts.*` keys (VS Code's names) color live charts: labels and legends (`charts.foreground`), grid lines
(`charts.lines`), series (`charts.blue`, `charts.orange`, `charts.green`, `charts.yellow`, `charts.purple` in that order,
the `chart1` to `chart5` slots) and a stacked chart's "Other" (`charts.gray`). `charts.red` is a status color (a failed
execution, say), never a series color, and `charts.succeeded` is a succeeded run in the SQL Server Agent and SSIS run
histories. Series colors are checked at 3:1 and chart text at 4.5:1 against the editor,
panel, widget and tile backgrounds. Under Windows High Contrast and other forced colors, charts use system colors and
tell series apart by dashes. A graph drawn on a canvas takes the system colors from `useSystemColors`
(`live/LiveChart.tsx`; `tests/forced-colors-drawings.test.ts` checks it), or gives way to a list.

A key that is not in the registry is ignored with a warning. Near misses get a "did you mean" suggestion, and a pasted
block of VS Code keys gets one summary warning.

### SQL syntax

`tokenColors` is a list of rules in the TextMate style VS Code uses:

```json
"tokenColors": [
  { "name": "Keywords", "scope": ["keyword", "storage.type"], "settings": { "foreground": "$accent", "fontStyle": "bold" } },
  { "scope": "comment, comment.quote", "settings": { "foreground": "#7f9f8e", "fontStyle": "italic" } }
]
```

- `scope` is a string (several scopes may be separated by commas) or an array of up to 32 strings.
- Varia has 16 scopes, matching the SQL editor's tokens; [`tokens.md`](tokens.md#sql-syntax-scopes-16) lists them and the
  common TextMate names accepted as aliases, such as `storage.type` for `keyword` and `constant.numeric` for `number`.
  Other scopes are ignored with a warning.
- A sub-scope such as `keyword.block` inherits from `keyword` unless a rule names it.
- `settings.foreground` takes any value above. `settings.fontStyle` is empty or up to four of `italic`, `bold`,
  `underline`, and `strikethrough`, separated by single spaces. Other settings, including `background`, are ignored.
- When several rules name the same scope, later rules win; `foreground` and `fontStyle` override independently. Comments
  are italic by default, so a rule that sets only their `foreground` keeps the italics; `"fontStyle": ""` removes them.
- Brackets are colored by nesting depth, like VS Code's bracket pair colorization, so their color comes from the
  `editorBracketHighlight.*` keys in `colors` rather than from the `delimiter` scopes.

## Problems and fallback

Varia checks every theme it loads. Problems are listed in a banner under the toolbar with the file, the JSON Pointer of
the entry (such as `harbor.json /palette/accent`), and a message.

- **Warnings** (a bad value, an unknown key or scope, a reference that does not resolve) drop only the affected entry,
  which keeps its default. The theme still loads. Warnings are shown when you choose or reload a theme, not at startup.
- **Errors** make the theme unusable (shown as "(invalid)" and disabled in the menu): the file cannot be read, is a link
  or folder, is larger than 128 KiB, is not UTF-8 or JSON, is nested too deeply, lacks a valid `kind`, `version`, `name`,
  or `type`, exceeds a count limit, or has a bad, reserved, or duplicate file name.
- If the selected theme is missing, unusable, or has no variant for the current mode, Varia shows the built-in theme of
  that type and an alert. The choice is kept, so fixing the file and choosing **Reload Themes** brings it back.

An `appearance.json` that cannot be parsed is set aside as `appearance.json.invalid-<id>.json` and the defaults are used.

## Limits

| Item | Limit |
| --- | --- |
| Theme file size | 128 KiB |
| Nesting depth and values per file | 8 levels, 20,000 values |
| Palette slots, color keys, token rules | 128, 1024, 256 |
| Scopes per rule, scope length | 32, 128 characters |
| Value length | 40 characters |
| `name`, `description`, `author`, `$schema` | 64, 512, 128, 256 characters |
| Reference chain | 4 hops |
| Theme files read | 64, in name order; the rest are skipped with a warning |
| Problems kept | 50 per file, 200 in total |

## Safety

Theme files are untrusted input. Only the main process reads them, through a closed grammar: values are rebuilt from
their numeric channels, so text such as `red;}body{display:none` never reaches the page, and the renderer checks the
result again before applying it. CSS variable names come from Varia's own registry, never from a file. Control and
bidirectional-text characters are removed from names, and the window chrome only ever receives opaque `#rrggbb` colors.

## For contributors

- Use title case for toolbar, page header and dialog buttons, menu commands and field labels. Capitalize the first
  and last words, verbs and other main words. Keep articles, short prepositions and coordinating conjunctions
  lowercase in the middle, as in **Open in Tab**, **Save as Script** and **Server Name**.
- Use sentence case for checkboxes, group headings, informational messages and actions inside notices, such as
  **Match case** and **Try again**. Match the visible words in accessible names. Keep the spelling of
  product names, acronyms, code and user data. Write labels in the right case at the source so a name such as
  **BigQuery** or a server chosen by the user keeps its capitalization.
- Colors live only in `src/shared/theme/`: the built-in palettes in `palette.ts` and the keys, their defaults, and the
  SQL scopes in `registry.ts`. CSS and TSX use `var(--varia-<key>)`, with dots in the key replaced by hyphens.
  `tests/theme-css.test.ts` rejects color literals in `styles.css` and renderer components and checks that every CSS key
  is used.
- To add a key, add it to the registry with a default, a description, and its consumers, give text and indicator colors
  a pair in `contrast-pairs.ts`, then regenerate the docs with `npx vitest run tests/theme-schema.test.ts -u`.
- `tests/theme-contrast.test.ts` holds both built-ins to WCAG AA (4.5:1 for text, 3:1 for focus rings, icons, and
  indicators, and 1.5:1 for resting 1 px input/button outlines so they do not alias harshly while focus and hover borders
  stay ≥ 3:1) on every surface each text color is drawn on, Monaco's widgets included, and fails when a `styles.css` rule
  sets a text color and a background without that pair. Disabled text stays exempt (WCAG 1.4.3). `tests/theme-fidelity.test.ts` holds the
  built-ins to the design language: graphite neutrals, one accent hue with status colors far from it, chart colors that
  stay apart for protanopia, deuteranopia and tritanopia and reach 3:1 on the editor, widget and panel backgrounds, NULL
  as muted italics, and a status bar tinted only while a query runs, the backend is down (error) or it does not respond (warning).
- Text comparisons tint added and removed lines through Monaco's `diffEditor.*` keys, in the results comparison's green and
  red but fainter: Monaco lays the text tint over the line tint, and comments must keep 4.5:1 on both together. The
  stronger `diffEditorOverview.*` colors mark the kind where no text sits: the margin's bar
  and signs, the overview ruler, and a line under the text that changed within a line, which its faint tint alone would not
  show. A line that is on one side only has none.
- Every key default names a slot or another key; no key has a literal default, so a theme recolors everything,
  the docking compass included.
- State is drawn with the states kit in `src/renderer/src/kit` (empty states, inline errors with Copy details, loading
  placeholders, status pills and environment tags, filter chips, live labels and metric tiles), never with ad-hoc
  colors. A tile that counts failures takes its tone from `failureTone`, so zero stays plain. An empty state's title says
  what is missing ("No schedule selected") without a full stop, and its detail says what to do. A pill has one of six tones (`src/shared/theme/tones.ts`: running, success, warning, critical, info, neutral),
  each with `statusPill.<tone>Background` and `Foreground` keys, and always carries a word; only an Object Explorer row
  without room for it shows a chip as its glyph and count, with the words in the row's tooltip and accessible name. `contrast-pairs.ts` holds
  every tone's text to 4.5:1 over every surface pills sit on (documents, panels, dialogs, tab strips, Object Explorer
  rows hovered, selected or active, every status bar state), so pill text uses the status surface texts
  (`errorSurfaceText`, `warningSurfaceText`, `successText`). `tests/states-kit.test.ts` checks the components' markup and words, and that a placeholder waits
  `--varia-motion-delay` (300 ms) before it appears.
- Use `StateChipPopover` for status details. Routine information and successful outcomes use the neutral editor widget
  border and standard popover shadow. Reserve a colored border and glow for warnings and errors. Keep status words and
  icons inside the popover so its meaning survives forced colors and custom themes. A BigQuery session and valid query
  parameters use the neutral frame. A cost warning or a parameter error uses an alert frame.
- Filter and search boxes omit trailing dots. **Filter** narrows the list in place. **Find** moves through matches.
  A filter or tab with a count puts it after the label, as in **Modified 2**. On Peek tabs, put the boxed shortcut
  digit first and the plain item count last, as in `[4] Columns 13`. The label separates the two numbers so the
  shortcut cannot be mistaken for part of the count. Reserve the space while counts load and shortcuts are hidden.
  The shared `Chip` shows a check when selected
  so it can be identified without color.
- Controls that repeat between pages come from the same kit: `SearchField` for a search or filter box (magnifier, clear
  button, Escape clears before it closes anything; in a flex row its class says how it grows), `Segmented` for a choice of
  one among two to four (`scroll` in a toolbar that can get narrow; `manual` where a change writes a project's
  files, goes back to a server or rebuilds a graph, so the arrow keys only move focus and Enter, Space or a click chooses;
  `busy` while a choice is applied, which keeps the focus `disabled` would lose; icon-only toggles, and choices of more than
  four are drawn otherwise), `RadioCards` for a choice among cards with a preview or a description, with the same keys (and `manual` where a card replaces other values too), the `page-tab` class for a page's or dialog's tabs, the smaller filled
  `ssis-sub-tab` for views of one thing (a package's canvases, a comparison's surfaces), both with `TabLabel`, which keeps
  the room of the selected weight, `Tile` with `failureTone` for a count of failures, `ZoomControls` for a graph's zoom, `MiddleEllipsis`
  with `nameEnds` for a name whose end tells it apart (with `spoken`, unless an accessible name already has the full text), and `document-verb` for the actions in a page's header. Two kinds of box
  are not search boxes: the typed line of a picker (the command palette, Go to Result), where Escape closes the picker, and
  the labeled fields of a filter form (Folder or Project in Integration Services Operations), where Escape puts back what
  applies. One search box does not use the component: the results toolbar's, which holds a match count, steps and what to
  search in the same `.search-field` frame. `tests/search-field.test.ts`, which lists all three exceptions, and
  `tests/page-parts.test.ts` hold the pages to this.
- A picker (`quickInput.show`) has a title row, its `title` or else its `ariaLabel`; only quick access goes without one. A question
  goes in the title, never the placeholder, which typing hides. Group labels are in sentence case and group several rows.
- Sizes are not theme keys. The type scale (nothing under 11 px), spacing, radii, shadows, motion, icon sizes and bar
  heights live in `metrics.ts`, and `:root` in `styles.css` repeats them as `--varia-size-*`, `--varia-line-*`,
  `--varia-space-*`, `--varia-radius-*`, `--varia-shadow-*` (offset and blur, followed by a color key),
  `--varia-motion-*`, `--varia-glyph-*`, `--varia-header`, `--varia-bar`, `--varia-control`, `--varia-row` and
  `--varia-status`. `tests/theme-css.test.ts` keeps the two equal and apart from the color keys' variables.
  `tests/theme-metrics.test.ts` rejects px font sizes, radii, shadows and literal durations outside the tokens (1 px
  indicator edges excepted), glyph sizes on rules other than the icons `glyphUse` lists, and font-size literals in
  renderer code; keeps the fast transition on `:hover` rules (state rules such as a selected row set `transition: none`);
  requires every looping animation, Monaco's codicon spinners included, to stop under reduced motion (which sets
  transitions to 0 ms); and regenerates [`metrics.md`](metrics.md) with `npx vitest run tests/theme-metrics.test.ts -u`.
- Reduced motion is opt-in: Varia plays every animation unless Environment › General › Reduce motion when the system
  asks (`environment.reduceMotionWithSystem`) is on and the system asks for reduced motion. The renderer then sets the
  root class `varia-reduced-motion` (`reducedMotionClass` in metrics.ts; `src/renderer/src/services/reduced-motion.ts`),
  which popouts and dialog windows copy from the main window; their own preference changes update it too, since a
  minimized main window reports none. Every reduced-motion rule in `styles.css` starts with
  `:root.varia-reduced-motion`, and no stylesheet or renderer module reads `prefers-reduced-motion` itself
  (`tests/reduced-motion.test.ts`). Dockview's stylesheet stops tab and group-chip transitions under the media query
  itself; Varia gives those elements none, leaves Dockview's `tabAnimation` unset and makes no tab groups, which the same
  test checks. Smoke runs emulate reduced motion in every window and follow it without the setting
  (`VARIA_TEST_FOLLOW_SYSTEM_MOTION`), so their checks never read a color partway through a transition.
- Fonts are not theme keys either: `src/renderer/src/fonts.ts` fixes the stacks (Segoe UI Variable Text, then Segoe
  UI, for the UI; Cascadia Mono, then Consolas, for results and messages; Cascadia Code for the editor, without
  ligatures), and `tests/theme-css.test.ts` checks that `styles.css` uses them.
- The shared control styles in `src/renderer/src/styles.css` give native inputs, selects and text areas `ui-field`,
  and buttons `ui-button`. They share focus, disabled treatment and the control height token. Use
  `data-control-size="dense"` for fields and actions in dense rows, and `data-control-variant="secondary"` for an
  outlined button. Use `primary` for the main action and `icon-button` with a named icon-only action. The containing
  layout supplies widths, label placement and space for long text. Empty check boxes and radio buttons use the input
  fill and border. Checked and mixed controls take the accent from `body`. Disabled controls and those in high contrast
  keep their native appearance. Text links are `link-button`. Use `kit/ListBox.tsx` for lists whose rows stay in view.
  Chromium draws the selection of a native `select` with several rows in its own blue.
- Use [DialogFooter](../../src/renderer/src/kit/DialogFooter.tsx) for dialog actions throughout SQL Workbench and SSIS Studio.
  Both use the same separator and transparent background, `--varia-space-2` vertical padding and `--varia-control`
  (26 px at the default density) buttons. Keep larger form controls in the dialog body. Use `wrap` for long action groups and `confirm`
  for an in-place discard question, which adds a warning background and focuses the safe choice.
- Dialog headings, bodies and footers start `--varia-space-4` from the edge. Give a dialog's width in a
  `.connection-modal.<name>-dialog` rule; `.<name>-dialog` alone loses to the shared width. In every group of actions, a
  document header's too, the button that acts comes first and the one that backs out (**Cancel**, **Close**, **Back** or **Keep Editing**) last; give
  it `data-autofocus` where a popover should start on it. A dialog over another dims the page by a third of the scrim more, not by a second whole one.
- **SSIS Studio actions.** Keep **Run Package** primary. Give **Save** on the package toolbar the same emphasis
  only while the package has unsaved changes. Use secondary buttons for **Edit**, **Edit Script** and **Save Data Flow**,
  and an outlined pill for **Unlock** in Solution Explorer. When the package designer is in front beside Properties,
  show the save status and shortcut in the pane. Elsewhere it can offer a secondary **Save**. Keep **Save** and **Revert** secondary
  for changes to files edited directly in Properties.
- **Unsaved changes** are a normal state. Use `documentTabs.modifiedIndicator` for the dot on a tab and on the Save
  button, with `CanvasText` in forced colors. Use neutral badges for unsaved package and Data Flow edits.
  Reserve warning colors for problems that need attention.
- End every selector in a class, attribute or tag. The browser tests a rule that ends in `*`, `:first-child`, `:not(…)` or an
  `:is(…)` with several alternatives against every element at each change of the page, so split the list, or name the tags in
  a `:where(…)`, which adds no weight. `tests/control-styles.test.ts` lists the few exceptions.
- The headings of groups inside a page, document or editor share one rule in `styles.css`, in sentence case: add the
  selector there. Keep headings inside a picker in sentence case. Capitals are for the menu or picker title, tags and pills.
  The heading of a `<details>` is
  `kit/Summary.tsx`, which draws the chevron.
- The interface uses US spelling (**Canceled**, **color**) and an ellipsis character (…) for a command that asks for more
  and for work under way. `tests/ui-source.test.ts` checks both, the button order and the disclosures.
- Focus is one 2 px ring in `focusBorder`, drawn inside a control's edge, where no bar, list or pane can cut it. It lies
  outside only where a ring inside would touch what it surrounds (check boxes, sliders, color swatches, disclosures,
  plain text and links, chart plots and their bars, notifications) or vanish in the accent (a `primary` button): the rule
  for shared controls at the top of `styles.css` lists those buttons, so add a new one there. The current row or cell
  inside a focused list or grid has a 1 px outline. A selected or pressed
  state drawn with a fill, border or shadow also needs a rule under forced colors, which repaint them: add its selector to
  the list at the end of `styles.css`, which gives it `Highlight` with `HighlightText`, or an outline where what is inside
  has states or colors of its own. Such a rule need not think of disabled controls: the `held` layer at the end of
  `styles.css` draws a disabled button, field or option in `GrayText` on `Canvas`, with a thick edge while it is also
  selected or pressed. Its `:not()` list leaves out the buttons that hold data (a run's bar in the SSIS history, an Agent
  operator's notifications) or a color to pick (the swatches of a connection and a tab): add a new one of these there and
  give its disabled state a rule of its own. Controls that a quick query or plan turns off for a moment (`data-run-starting`,
  `data-previous`) keep their fill and edge for `--varia-motion-delay`; a new mark of that kind belongs in the layer too. A color key keeps its color with `forced-color-adjust: none`. A splitter between panes
  shows a 1 px line there, unless it lies on its pane's border, and `Highlight` while hovered, focused or dragged: add a
  new one to the splitter rule in `styles.css`.
  `tests/control-styles.test.ts` checks the ring and the splitters and finds states without such a rule. A chosen color
  swatch shows a check mark, or a neutral ring where a mark would not stand out, so it cannot be taken for the focused
  one. Editors use Monaco's own high-contrast themes under forced colors. The SQL samples in **Fonts and Colors** and
  **Monaco Advanced** follow the editor's syntax colors when you switch contrast themes.
- Icons come from the registry in `src/shared/icons.ts` ([`icons.md`](../icons.md)): codicons, plus Varia's own stroke
  icons for database objects, drawn on the 16 px grid. Catalogues name icons by registry id, the renderer draws them
  only through `Icon.tsx` (or `codiconClass` where Monaco takes a class), and icons take their color from theme keys
  such as `icon.foreground` and `objectExplorer.objectIconForeground`. `tests/icons.test.ts` checks the codicons exist,
  keeps the SVG drawings inside the grid with straight lines on half pixels, and regenerates `icons.md` with
  `npx vitest run tests/icons.test.ts -u`.
- `scripts/theme-smoke.mjs`, part of `npm run test:smoke`, switches themes in the real app and saves
  `artifacts/theme-dark.png` and `artifacts/theme-light.png`.
