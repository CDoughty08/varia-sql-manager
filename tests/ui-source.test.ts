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
  // A template is one text, its values left out, so what follows a value is not taken for a text of its own.
  return node.type === 'TemplateLiteral' ? (node.quasis as Node[]).map(({ value }) => (value as { readonly cooked?: string }).cooked).join('0') : undefined
}
const at = ({ file, text }: Source, start: number) => `${file}:${text.slice(0, start).split('\n').length}`

describe('the words of the interface', () => {
  const phrases = sources.filter(({ file }) => !notInterface.test(file)).flatMap(source => {
    const found: { readonly where: string; readonly words: string }[] = []
    visit(source.program, node => {
      const words = wordsOf(node)
      // A single word in lower case is a code, a class or a key ('cancelled' is a query's status), not a phrase.
      if (words && (/\w\s|\s\w/.test(words) || /^[A-Z][a-z]+\W*$/.test(words) || node.type === 'JSXText')) found.push({ where: at(source, node.start), words })
    })
    return found
  })

  it('uses the US spelling, as SQL Server and the buttons do', () => {
    const british = /(?<![\w-])(?:[Cc]ancell(?:ed|ing)|(?:un)?[Cc]olour\w*|[Bb]ehaviours?|[Uu]nrecognised|[Gg]rey(?:ed)?)(?![\w-])/
    expect(phrases.filter(({ words }) => british.test(words)).map(({ where, words }) => `${where} ${words.trim()}`)).toEqual([])
  })

  it('ends an open action or a wait with an ellipsis, not three dots', () => {
    // Three dots inside SQL syntax ("WITH ... SELECT") stand between words.
    expect(phrases.filter(({ words }) => /[^\s.]\.\.\.\s*$/.test(words) && !/^(?:SELECT|DECLARE|--)/m.test(words)).map(({ where, words }) => `${where} ${words.trim()}`)).toEqual([])
  })

  it('is spelled the same in the backend\'s messages', () => {
    const files = globSync('backend/Varia*/**/*.cs').map(posix).filter(file => !/\/(?:bin|obj)\/|\.Tests\//.test(file))
    const wrong = files.flatMap(file => readFileSync(file, 'utf8').split('\n').flatMap((line, index) => /^\s*\/\//.test(line) ? []
      : [...line.matchAll(/"(?:[^"\\]|\\.)*"/g)].filter(([text]) => text === '"Cancelled"' && !line.includes('Equals(') || /(?:was|not|be|or|Execution|Server) cancelled\b|[Cc]ancelling (?:is|a)\b|[^\s."]\.\.\."$/.test(text)).map(([text]) => `${file}:${index + 1} ${text}`)))
    expect(files.length).toBeGreaterThan(100)
    expect(wrong).toEqual([])
  })
})

describe('the parts of the interface', () => {
  const tag = (node: Node) => ((node.openingElement as Node | undefined)?.name as { readonly name?: string } | undefined)?.name
  const bare = (node: Node): Node => node.type === 'ParenthesizedExpression' ? bare(node.expression as Node) : node
  /** The buttons a child of a group can be, also behind a condition: `busy ? <Cancel> : <Close>` is one place with two. */
  const buttonsOf = (child: Node): readonly Node[] => {
    const node = bare(child)
    if (node.type === 'JSXElement') return tag(node) === 'button' ? [node] : []
    if (node.type === 'JSXExpressionContainer') return buttonsOf(node.expression as Node)
    if (node.type === 'LogicalExpression') return buttonsOf(node.right as Node)
    return node.type === 'ConditionalExpression' ? [...buttonsOf(node.consequent as Node), ...buttonsOf(node.alternate as Node)] : []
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

  it('capitalizes main words in toolbar, header, dialog footer and field names', () => {
    const minor = /^(?:a|an|and|as|at|but|by|for|from|in|into|nor|of|on|or|per|the|to|via|with)$/
    const attribute = (node: Node, key: string) => {
      const attributes = (node.openingElement as Node).attributes as Node[]
      return (attributes.find(item => (item.name as Node | undefined)?.name === key)?.value as Node | undefined)?.value
    }
    const checked = new Set<string>()
    const wrong: string[] = []
    for (const source of sources.filter(({ file }) => file.endsWith('.tsx'))) {
      const check = (node: Node, value: unknown) => {
        // Only whole, plain labels. Code, placeholders, user text and explanatory sentences have their own spelling.
        if (typeof value !== 'string' || !/^[A-Za-z]+(?: [A-Za-z]+)+[:…]?$/.test(value)) return
        const words = value.match(/[A-Za-z]+/g)!
        checked.add(value)
        const incorrect = words.some((word, i) => {
          if (word === 'gcloud' || /^[A-Z]+$/.test(word)) return false
          const small = i > 0 && i < words.length - 1 && minor.test(word.toLowerCase())
          return small ? word !== word.toLowerCase() : /^[a-z]/.test(word)
        })
        if (incorrect) wrong.push(at(source, node.start) + ' ' + value)
      }
      visit(source.program, group => {
        if (group.type !== 'JSXElement') return
        const kind = tag(group)
        if (kind === 'select' || kind === 'textarea' || kind === 'input' && attribute(group, 'type') !== 'checkbox') check(group, attribute(group, 'aria-label'))
        if (!/^(?:DialogFooter|DocumentHeader|PageHeader|Toolbar|header)$/.test(kind ?? '') && attribute(group, 'role') !== 'toolbar') return
        visit(group, node => {
          if (node.type !== 'JSXElement' || tag(node) !== 'button') return
          check(node, attribute(node, 'aria-label'))
          if ((node.children as Node[]).every(child => child.type === 'JSXText' || tag(child) === 'Icon')) check(node, label(node))
        })
      })
    }
    expect(checked.size).toBeGreaterThan(100)
    expect(wrong).toEqual([])
  })

  const backsOut = /^(?:Cancel|Close|Back|Go Back|Keep Editing)+$/

  it('ends every group of actions with the button that backs out, after every one that acts', () => {
    let groups = 0
    const wrong = sources.filter(({ file }) => file.endsWith('.tsx')).flatMap(source => {
      const found: string[] = []
      visit(source.program, node => {
        if (node.type !== 'JSXElement' && node.type !== 'JSXFragment') return
        const places = (node.children as Node[]).map(buttonsOf).filter(buttons => buttons.length)
        const leaves = (buttons: readonly Node[]) => buttons.every(button => backsOut.test(label(button)))
        const leave = places.findIndex(leaves)
        if (leave < 0 || places.length < 2) return
        groups++
        if (!places.slice(leave).every(leaves)) found.push(at(source, places[leave][0].start))
      })
      return found
    })
    expect(groups).toBeGreaterThan(30)
    expect(wrong).toEqual([])
  })

  it('ends a document header\'s verbs, and any other list of actions drawn as buttons, the same way', () => {
    let groups = 0
    const property = (item: Node, name: string) => (item.properties as Node[]).find(value => value.type === 'Property' && (value.key as { readonly name?: string }).name === name)?.value as Node | undefined
    // What a button does tells an action from a choice in a list to pick from, which may start on Cancel.
    const labelled = (item: Node | null) => item?.type === 'ObjectExpression' && ['command', 'run', 'answer'].some(name => property(item, name)) ? property(item, 'label') : undefined
    const wrong = sources.flatMap(source => {
      const found: string[] = []
      visit(source.program, node => {
        if (node.type !== 'ArrayExpression') return
        const items = node.elements as (Node | null)[], leaves = items.map(item => { const words = labelled(item); return !!words && backsOut.test(wordsOf(words) ?? '') })
        const leave = leaves.indexOf(true)
        if (leave < 0 || items.length < 2) return
        groups++
        if (leaves.includes(false, leave)) found.push(at(source, items[leave]!.start))
      })
      return found
    })
    expect(groups).toBeGreaterThan(3)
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
