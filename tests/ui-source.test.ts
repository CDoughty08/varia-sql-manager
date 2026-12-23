import { globSync, readFileSync } from 'node:fs'
import { parseSync } from 'vite'
import { describe, expect, it } from 'vitest'

interface Node { readonly type: string; readonly start: number; readonly end: number; readonly [key: string]: unknown }
interface Source { readonly file: string; readonly text: string; readonly program: Node }

const posix = (file: string) => file.replaceAll('\\', '/')
/** Generators' prose, and names and messages that are not Varia's own words. */
const notInterface = /\/docs\.ts$|gesture-docs|shared\/(?:icons|theme)|(?:live|activity)\/catalog|context-keys|main\/updater|\.generated\./
const sources: readonly Source[] = globSync('src/**/*.{ts,tsx}').map(posix).map(file => {
  const text = readFileSync(file, 'utf8')
  return { file, text, program: parseSync(file, text).program as unknown as Node }
})

function visit(value: unknown, see: (node: Node) => void): void {
  if (Array.isArray(value)) { for (const item of value) visit(item, see); return }
  if (!value || typeof value !== 'object') return
  const node = value as Node
  if (typeof node.type === 'string') see(node)
  for (const key in node) if (key !== 'type') visit(node[key], see)
}
const wordsOf = (node: Node): string | undefined => {
  if (node.type === 'JSXText' || node.type === 'Literal' && typeof node.value === 'string') return node.value as string
  return node.type === 'TemplateElement' ? (node.value as { readonly cooked?: string }).cooked : undefined
}
const at = ({ file, text }: Source, start: number) => `${file}:${text.slice(0, start).split('\n').length}`

describe('the words of the interface', () => {
  const phrases = sources.filter(({ file }) => !notInterface.test(file)).flatMap(source => {
    const found: { readonly where: string; readonly words: string }[] = []
    visit(source.program, node => {
      const words = wordsOf(node)
      // A single word in lower case is a code, a class or a key ('cancelled' is a query's status), not a phrase.
      if (words && (/\w\s|\s\w/.test(words) || /^[A-Z][a-z]+\W*$/.test(words))) found.push({ where: at(source, node.start), words })
    })
    return found
  })

  it('uses the US spelling, as SQL Server and the buttons do', () => {
    const british = /(?<![\w-])(?:[Cc]ancell(?:ed|ing)|(?:un)?[Cc]olour\w*|[Bb]ehaviours?|[Uu]nrecognised|[Gg]rey(?:ed)?)(?![\w-])/
    expect(phrases.filter(({ words }) => british.test(words)).map(({ where, words }) => `${where} ${words.trim()}`)).toEqual([])
  })

  it('ends an open action or a wait with an ellipsis, not three dots', () => {
    // Three dots inside SQL syntax ("WITH ... SELECT") stand between words.
    expect(phrases.filter(({ words }) => /[A-Za-z]\.\.\.\s*$/.test(words) && !/^(?:SELECT|DECLARE|--)/m.test(words)).map(({ where, words }) => `${where} ${words.trim()}`)).toEqual([])
  })

  it('is spelled the same in the backend\'s messages', () => {
    const files = globSync('backend/Varia*/**/*.cs').map(posix).filter(file => !/\/(?:bin|obj)\/|\.Tests\//.test(file))
    const wrong = files.flatMap(file => readFileSync(file, 'utf8').split('\n').flatMap((line, index) => /^\s*\/\//.test(line) ? []
      : [...line.matchAll(/"(?:[^"\\]|\\.)*"/g)].filter(([text]) => text === '"Cancelled"' && !line.includes('Equals(') || /(?:was|not|be|or|Execution|Server) cancelled\b|[Cc]ancelling (?:is|a)\b|[A-Za-z]\.\.\."$/.test(text)).map(([text]) => `${file}:${index + 1} ${text}`)))
    expect(files.length).toBeGreaterThan(100)
    expect(wrong).toEqual([])
  })
})

describe('the parts of the interface', () => {
  const tag = (node: Node) => ((node.openingElement as Node | undefined)?.name as { readonly name?: string } | undefined)?.name
  const bare = (node: Node): Node => node.type === 'ParenthesizedExpression' ? bare(node.expression as Node) : node
  /** The button a child of a group is, also behind a condition. */
  const buttonOf = (child: Node): Node | undefined => {
    if (child.type === 'JSXElement') return tag(child) === 'button' ? child : undefined
    if (child.type !== 'JSXExpressionContainer') return undefined
    const expression = bare(child.expression as Node)
    return expression.type === 'LogicalExpression' ? buttonOf(bare(expression.right as Node)) : undefined
  }
  /** A button's words, every one it can show: a button that says Cancel, then Close, reads "CancelClose". */
  const label = (button: Node) => {
    let words = ''
    const read = (value: unknown): void => {
      if (Array.isArray(value)) { value.forEach(read); return }
      if (!value || typeof value !== 'object') return
      const node = value as Node
      if (node.type === 'JSXElement') { read(node.children); return }
      words += wordsOf(node) ?? ''
      for (const key in node) if (key !== 'type') read(node[key])
    }
    read(button.children)
    return words.replace(/\s+/g, ' ').trim()
  }

  it('ends every group of actions with Cancel, Close or Back, after the button that acts', () => {
    let groups = 0
    const wrong = sources.filter(({ file }) => file.endsWith('.tsx')).flatMap(source => {
      const found: string[] = []
      visit(source.program, node => {
        if (node.type !== 'JSXElement' && node.type !== 'JSXFragment') return
        const buttons = (node.children as Node[]).flatMap(child => buttonOf(child) ?? [])
        const leave = buttons.findIndex(button => /^(?:Cancel|Close|Back|CancelClose|CloseCancel)$/.test(label(button)))
        if (leave < 0 || buttons.length < 2) return
        groups++
        const acts = (button: Node) => { const opening = button.openingElement as Node; return /\b(?:primary|danger)\b/.test(source.text.slice(opening.start, opening.end)) }
        if (buttons.slice(leave + 1).some(acts)) found.push(at(source, buttons[leave].start))
      })
      return found
    })
    expect(groups).toBeGreaterThan(30)
    expect(wrong).toEqual([])
  })

  it('heads every disclosure with the shared chevron, never the browser\'s triangle', () => {
    const own = sources.flatMap(source => {
      const found: string[] = []
      visit(source.program, node => { if (node.type === 'JSXElement' && tag(node) === 'summary') found.push(source.file) })
      return found
    })
    expect(own).toEqual(['src/renderer/src/kit/Summary.tsx'])
  })
})
