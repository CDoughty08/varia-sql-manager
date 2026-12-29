import { scanGoogleSql } from './lexer'

const mayMatter = /\b(?:temp|temporary|call|execute|_session|dataset_id|dataset_project_id)\b/i

/**
 * Whether running this SQL in a BigQuery session may change what a table name without its project means there afterwards:
 * it sets `@@dataset_id` or `@@dataset_project_id`, makes a temporary table (which a one-part name finds first), or runs
 * SQL that cannot be read from here (a procedure's, or EXECUTE IMMEDIATE's).
 */
export function mayChangeSessionNames(sql: string): boolean {
  if (!mayMatter.test(sql)) return false
  let sets = false, names = false, temporary = false, at = false
  for (const token of scanGoogleSql(sql)) {
    if (token.kind === 'whitespace' || token.kind === 'comment') continue
    const text = sql.slice(token.start, token.end).toUpperCase()
    if (token.kind === 'quotedIdentifier' ? /_SESSION\b/.test(text) : token.kind === 'word' && (text === 'CALL' || text === 'EXECUTE' || text === '_SESSION')) return true
    if (temporary && token.kind === 'word' && text === 'TABLE') return true
    temporary = token.kind === 'word' && (text === 'TEMP' || text === 'TEMPORARY')
    sets ||= token.kind === 'word' && text === 'SET'
    // Written apart (`@@ dataset_id`), the name is a token of its own.
    names ||= token.kind === 'systemVariable' && text.includes('DATASET') || at && token.kind !== 'punctuation' && text.includes('DATASET')
    at = text === '@'
    if (sets && names) return true
  }
  return false
}
