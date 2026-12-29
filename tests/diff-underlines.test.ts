// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { linesDiffComputers } from 'monaco-editor/editor/common/diff/linesDiffComputers.js'
import { LineTokens } from 'monaco-editor/editor/common/tokens/lineTokens.js'
import { InlineDecoration } from 'monaco-editor/editor/common/viewModel/inlineDecorations.js'
import { LineSource, RenderOptions, renderLines } from 'monaco-editor/editor/browser/widget/diffEditor/components/diffEditorViewZones/renderLines.js'
import { selectorParts } from './fixtures/css-cascade'
import { stylesheetRules } from './fixtures/css-rules'

const underlines = (color: string) => stylesheetRules().filter(({ selector, declarations }) => /\.(?:line|char)-/.test(selector) && declarations.some(({ property, value }) => property === 'box-shadow' && value.includes(`diffEditorOverview-${color}Foreground`)))

/** The removed lines as Monaco draws them in the inline view (diffEditorViewZones.js), in an editor. */
function removedLines(original: readonly string[], modified: readonly string[]): HTMLElement {
  const editor = document.createElement('div')
  editor.className = 'monaco-diff-editor'
  const lines = editor.appendChild(document.createElement('div'))
  lines.className = 'monaco-editor'
  const options = new RenderOptions(2, { isMonospace: true, spaceWidth: 7, middotWidth: 7, wsmiddotWidth: 7, getMassagedFontFamily: () => '' }, false, 7, 0, 18, 10, 10000, 'none', false, '', 10)
  for (const change of linesDiffComputers.getDefault().computeDiff(original, modified, { ignoreTrimWhitespace: false, maxComputationTimeMs: 0, computeMoves: false }).changes) {
    const first = change.original.startLineNumber - 1, zone = lines.appendChild(document.createElement('div'))
    const tokens = original.slice(first, change.original.endLineNumberExclusive - 1)
      .map(line => LineTokens.createFromTextAndMetadata((line.match(/\s+|\w+|[^\s\w]+/g) ?? []).map((text, index) => ({ text, metadata: (index % 3 + 1) << 15 })), undefined))
    renderLines(new LineSource(tokens), options, (change.innerChanges ?? []).map(inner => new InlineDecoration(inner.originalRange.delta(-first), 'char-delete', 0)), zone)
  }
  return editor
}

describe('the line under changed text in a text comparison', () => {
  it('is in the color of its side, and leaves out what Monaco draws as wide as the editor', () => {
    const overlay = (kind: string) => `.monaco-diff-editor .monaco-editor .cdr.char-${kind}:not(.diff-range-empty, [style*="width:100%"])`
    const wordsOfRemovedLine = '.monaco-diff-editor .monaco-editor .view-line > span:has(:not(.char-delete)) > .char-delete'
    for (const [color, selectors] of [['inserted', [overlay('insert')]], ['removed', [overlay('delete'), wordsOfRemovedLine]]] as const) {
      expect(underlines(color).map(({ selector, at }) => [selectorParts(selector), at.includes('@media (forced-colors: none)')])).toEqual([[selectors, true]])
    }
    // A line that is on one side only.
    expect(readFileSync('node_modules/monaco-editor/esm/vs/editor/browser/viewParts/decorations/decorations.js', 'utf8')).toContain('" style="left:0;width:100%;"></div>')
  })
  it('marks the changed words of a removed line in the inline view, and no line that is gone as a whole', () => {
    const editor = removedLines(
      ['CREATE TABLE [dbo].[Orders] (', '  [Id] int NOT NULL,', '  [Column5] int,', '  [Column6] int,', '  [Note] nvarchar(80)', ')'],
      ['CREATE TABLE [dbo].[Orders] (', '  [Id] int NULL,', '  [Note] nvarchar(18)', ')'])
    // Every word of the two that are gone is changed text too.
    expect([...editor.querySelectorAll('.view-line')].filter(line => [...line.querySelectorAll('span > span')].every(word => word.classList.contains('char-delete')))).toHaveLength(2)
    const selector = underlines('removed').flatMap(rule => selectorParts(rule.selector)).join(', ')
    expect([...editor.querySelectorAll(selector)].map(word => word.textContent!.trim()).filter(Boolean)).toEqual(['NOT', '80'])
  })
})
