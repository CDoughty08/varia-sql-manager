import type { SqlFormatBehavior } from '../formatting/schema'
import type { SettingDef } from './types'

const page = 'textEditor.sqlFormatting'
const group = 'Engine behavior'

/**
 * Tools › Options › Text Editor › SQL Formatting — Engine Behavior (`[B]`) settings.
 * Kept explicitly outside formatting profiles and forbidden inside `.varia-format.json`.
 */
export const sqlFormattingSettings = [
  {
    key: 'textEditor.sqlFormatting.parseFailurePolicy',
    page,
    group,
    type: 'enum',
    label: 'Parse failure policy',
    title: 'SQL formatting parse failure policy',
    description: 'How the formatter handles a statement with syntax errors: skip only that statement, apply safe token-level casing only, or abort the entire format.',
    values: [
      { value: 'skipStatement', label: 'Skip failing statement' },
      { value: 'casingOnly', label: 'Casing only' },
      { value: 'abort', label: 'Abort formatting' }
    ],
    default: 'skipStatement',
    keywords: ['format', 'formatter', 'parse', 'error', 'syntax']
  },
  {
    key: 'textEditor.sqlFormatting.verifyFormattingOutput',
    page,
    group,
    type: 'boolean',
    label: 'Verify formatting output',
    title: 'Verify SQL formatting output',
    description: 'Run full dialect-aware token verification and 2nd-pass idempotence checks before applying formatted SQL; aborts safely and keeps source text unchanged on any mismatch.',
    default: true,
    keywords: ['format', 'verify', 'idempotent', 'safety']
  },
  {
    key: 'textEditor.sqlFormatting.lintOnlyMode',
    page,
    group,
    type: 'boolean',
    label: 'Lint-only mode (report without editing)',
    title: 'SQL formatting lint-only mode',
    description: 'Inspect and report formatting differences, conflicts, and diagnostics without modifying editor text.',
    default: false,
    keywords: ['format', 'lint', 'dry run', 'report']
  },
  {
    key: 'textEditor.sqlFormatting.confirmRewriteDiff',
    page,
    group,
    type: 'boolean',
    label: 'Confirm before applying Rewrite rules',
    title: 'Confirm SQL formatting Rewrite rules',
    description: 'Ask for confirmation whenever a format run applies Rewrite-class changes such as WHERE anchors, column qualification, or identifier casing.',
    default: false,
    keywords: ['format', 'rewrite', 'confirm', 'diff']
  },
  {
    key: 'textEditor.sqlFormatting.formatOnSave',
    page,
    group,
    type: 'boolean',
    label: 'Format on save',
    title: 'Format SQL on save',
    description: 'Automatically format already-saved SQL query files before writing to disk on Save, Save All, or close-prompt Save using the tab\'s resolved formatting profile. Skips untitled first saves and Save As, and reverts the format edit if a save prompt is cancelled.',
    default: false,
    keywords: ['format', 'save', 'auto']
  },
  {
    key: 'textEditor.sqlFormatting.formatOnPaste',
    page,
    group,
    type: 'boolean',
    label: 'Format on paste',
    title: 'Format SQL on paste',
    description: 'Automatically format pasted SQL text in query editors using the tab\'s resolved formatting profile.',
    default: false,
    keywords: ['format', 'paste', 'auto']
  },
  {
    key: 'textEditor.sqlFormatting.formatOnExecute',
    page,
    group,
    type: 'boolean',
    label: 'Format on execute',
    title: 'Format SQL on execute',
    description: 'Automatically format the active query document before executing it.',
    default: false,
    keywords: ['format', 'execute', 'run', 'auto']
  },
  {
    key: 'textEditor.sqlFormatting.trimTrailingWhitespace',
    page,
    group,
    type: 'boolean',
    label: 'Trim trailing whitespace',
    title: 'Trim trailing whitespace when formatting SQL',
    description: 'Remove trailing spaces and tabs from lines when formatting SQL.',
    default: true,
    keywords: ['format', 'whitespace', 'trailing', 'trim']
  },
  {
    key: 'textEditor.sqlFormatting.insertFinalNewline',
    page,
    group,
    type: 'boolean',
    label: 'Insert final newline',
    title: 'Insert final newline when formatting SQL',
    description: 'Ensure formatted SQL documents end with a trailing newline.',
    default: true,
    keywords: ['format', 'newline', 'eof']
  },
  {
    key: 'textEditor.sqlFormatting.lineEndings',
    page,
    group,
    type: 'enum',
    label: 'Line endings',
    title: 'SQL formatting line endings',
    description: 'Preserve the document\'s existing line endings or normalize formatted output to LF or CRLF.',
    values: [
      { value: 'preserve', label: 'Preserve' },
      { value: 'lf', label: 'LF (\\n)' },
      { value: 'crlf', label: 'CRLF (\\r\\n)' }
    ],
    default: 'preserve',
    keywords: ['format', 'eol', 'lf', 'crlf', 'line endings']
  }
] as const satisfies readonly SettingDef[]

export function sqlFormatBehaviorFromSettings(values: Readonly<Record<string, unknown>>): SqlFormatBehavior {
  const parseFailurePolicy = values['textEditor.sqlFormatting.parseFailurePolicy']
  const lineEndings = values['textEditor.sqlFormatting.lineEndings']
  return {
    parseFailurePolicy: parseFailurePolicy === 'casingOnly' || parseFailurePolicy === 'abort' ? parseFailurePolicy : 'skipStatement',
    verifyFormattingOutput: values['textEditor.sqlFormatting.verifyFormattingOutput'] !== false,
    lintOnlyMode: values['textEditor.sqlFormatting.lintOnlyMode'] === true,
    confirmRewriteDiff: values['textEditor.sqlFormatting.confirmRewriteDiff'] === true,
    formatOnSave: values['textEditor.sqlFormatting.formatOnSave'] === true,
    formatOnPaste: values['textEditor.sqlFormatting.formatOnPaste'] === true,
    formatOnExecute: values['textEditor.sqlFormatting.formatOnExecute'] === true,
    trimTrailingWhitespace: values['textEditor.sqlFormatting.trimTrailingWhitespace'] !== false,
    insertFinalNewline: values['textEditor.sqlFormatting.insertFinalNewline'] !== false,
    lineEndings: lineEndings === 'lf' || lineEndings === 'crlf' ? lineEndings : 'preserve'
  }
}
