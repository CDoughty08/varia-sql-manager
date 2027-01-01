import type { SettingDef } from './types'

/** Text Editor pages: the query editor's Monaco options and its models' indentation. */
export const textEditorSettings = [
  {
    key: 'textEditor.sql.errorChecking', page: 'textEditor.transactSql.intelliSense', group: 'IntelliSense', label: 'Enable error checking', type: 'boolean', default: true,
    keywords: ['sql', 'diagnostics', 'errors', 'warnings', 'squiggles'], description: 'Checks query syntax and database object references while editing. Red underlines mark errors and yellow underlines mark warnings. Analysis does not execute the query.'
  },
  {
    key: 'textEditor.dragAndDrop', page: 'textEditor.general', group: 'Settings', label: 'Enable mouse click to perform drag-and-drop text editing', type: 'boolean', default: true,
    keywords: ['drag', 'drop'], description: 'Selected text can be dragged to move it, or copied with Ctrl held (Option on macOS).'
  },
  {
    key: 'textEditor.multiCursorModifier', page: 'textEditor.general', group: 'Settings', label: 'Add a Cursor With', type: 'enum', default: 'alt',
    values: [{ value: 'alt', label: 'Alt+Click (Option on macOS)' }, { value: 'ctrlCmd', label: 'Ctrl+Click (Command on macOS)' }], keywords: ['multi-cursor', 'multiple cursors', 'caret', 'mouse'],
    description: 'The modifier that adds another cursor where you click in the query editor. The mouse gestures list shows it too.'
  },
  {
    key: 'textEditor.delimiterHighlighting', page: 'textEditor.general', group: 'Settings', label: 'Automatic delimiter highlighting', type: 'boolean', default: true,
    keywords: ['brackets', 'parentheses', 'match'], description: 'Highlights the bracket or parenthesis that matches the one at the caret. Large values opened from the results never match brackets.'
  },
  {
    key: 'textEditor.highlightCurrentLine', page: 'textEditor.general', group: 'Display', label: 'Highlight current line', type: 'boolean', default: true,
    description: 'Highlights the line that holds the caret.'
  },
  {
    key: 'textEditor.sql.wordWrap', page: 'textEditor.transactSql.general', group: 'Settings', label: 'Word wrap', type: 'boolean', default: false,
    keywords: ['wrap', 'alt+z'], description: 'Wraps long lines at the edge of the editor instead of scrolling. Edit › Advanced › Word Wrap changes it too (Alt+Z on Windows and Linux).'
  },
  {
    key: 'textEditor.sql.viewWhiteSpace', page: 'textEditor.transactSql.general', group: 'Display', label: 'View white space', type: 'boolean', default: false, hidden: true,
    keywords: ['whitespace', 'tabs', 'spaces'], description: 'Shows spaces as dots and tabs as arrows. Edit › Advanced › View White Space changes it; Options has no row for it.'
  },
  {
    key: 'textEditor.sql.lineNumbers', page: 'textEditor.transactSql.general', group: 'Display', label: 'Line numbers', type: 'boolean', default: true,
    keywords: ['gutter'], description: 'Shows line numbers beside the query text.'
  },
  {
    key: 'textEditor.sql.tabSize', page: 'textEditor.transactSql.tabs', group: 'Tab', label: 'Tab Size', type: 'integer', min: 1, max: 60, default: 4,
    keywords: ['indent', 'indentation'], description: 'The number of columns between tab stops. With Keep tabs, Tab inserts a tab character and moves to the next stop.'
  },
  {
    key: 'textEditor.sql.indentSize', page: 'textEditor.transactSql.tabs', group: 'Tab', label: 'Indent Size', type: 'integer', min: 1, max: 60, default: 4,
    enabledBy: { key: 'textEditor.sql.tabs', values: ['spaces'] },
    keywords: ['indent', 'indentation'], description: 'The number of columns per indent with Insert spaces. Keep tabs uses Tab Size instead and remembers this value for Insert spaces.'
  },
  {
    key: 'textEditor.sql.tabs', page: 'textEditor.transactSql.tabs', group: 'Tab', label: 'Tab Characters', type: 'enum', presentation: 'radio', default: 'tabs',
    values: [{ value: 'spaces', label: 'Insert spaces' }, { value: 'tabs', label: 'Keep tabs' }], keywords: ['indent', 'indentation', 'spaces', 'insert spaces', 'keep tabs'],
    description: 'Whether Tab and indentation insert spaces or tab characters. The indentation already in a query is not detected.'
  }
] as const satisfies readonly SettingDef[]
