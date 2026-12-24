import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { colorKeys, colorRegistry, cssVariable, type ColorKey } from '../src/shared/theme/registry'
import { densityVariables, metricVariables, reducedMotionRoot, reducedMotionVariables } from '../src/shared/theme/metrics'
import { editorFontFamily, monoFontFamily, uiFontFamily } from '../src/renderer/src/fonts'
import { stylesheetRules, unbalancedBrace } from './fixtures/css-rules'
import { liveTones } from '../src/shared/live/catalog'

const rendererDir = 'src/renderer/src'
const stylesheet = readFileSync(join(rendererDir, 'styles.css'), 'utf8')
const css = stylesheet.replace(/\/\*[\s\S]*?\*\//g, '')
/** Every renderer stylesheet: a component's own file takes its colors from the same registry. */
const sheets = readdirSync(rendererDir, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.css'))
const allCss = sheets.map(file => readFileSync(join(rendererDir, file), 'utf8')).join('\n').replace(/\/\*[\s\S]*?\*\//g, '')
const sources = readdirSync(rendererDir, { recursive: true, encoding: 'utf8' }).filter(file => /\.tsx?$/.test(file) && !file.endsWith('.d.ts'))
  .map(file => ({ file, code: readFileSync(join(rendererDir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1') }))
const fontVariables = ['--varia-font-ui', '--varia-font-mono']
const metrics = metricVariables(), metricNames = Object.keys(metrics)
// CSS Color 4 named colors; `transparent` and `currentColor` stay allowed.
const namedColors = new Set(('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral '
  + 'cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred '
  + 'darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite '
  + 'forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen '
  + 'lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray '
  + 'lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue '
  + 'mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid '
  + 'palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon '
  + 'sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white '
  + 'whitesmoke yellow yellowgreen').split(' '))
const colorFunction = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\(/i
const hexLiteral = /#[0-9a-fA-F]{3,8}\b/
/** Every `prop: value` in the stylesheet, with its rule's selector. */
const declarations = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selector, body]) => body.split(';').map(part => part.trim()).filter(Boolean).map(part => {
  const colon = part.indexOf(':')
  return { selector: selector.trim(), property: part.slice(0, colon).trim(), value: part.slice(colon + 1).trim() }
}))
// With or without a fallback, which would hide a name that does not exist.
const variablesIn = (text: string) => [...text.matchAll(/var\(\s*(--varia-[A-Za-z0-9-]+)\s*[,)]/g)].map(match => match[1])
const keyByVariable = new Map(colorKeys.map(key => [cssVariable(key), key]))

describe('theme tokens in the renderer', () => {
  it('pairs every brace in every renderer stylesheet, so no block left open swallows the rules after it', () => {
    expect(sheets).toContain('styles.css')
    for (const sheet of sheets) expect(unbalancedBrace(readFileSync(join(rendererDir, sheet), 'utf8')), sheet).toBeUndefined()
    expect(unbalancedBrace('.a { color: red; }\n/* a\ncomment */ @media print {\n  .b { color: blue; }\n.c { color: green; }')).toBe('the block opened on line 3 never closes')
    expect(unbalancedBrace('.a { color: red; } }')).toBe('an extra } on line 1')
  })
  it('holds no control characters, which a CSS escape that lost its backslash (a glyph in content) leaves', () => {
    expect(stylesheet).not.toMatch(/[\u0000-\u0008\u000e-\u001f]/)
  })

  it('styles a class two components share only once at its base, so neither restyles the other\'s', () => {
    const rules = new Map<string, number>()
    for (const { at, selector } of stylesheetRules()) if (!at.length && /^\.[\w-]+$/.test(selector)) rules.set(selector.slice(1), (rules.get(selector.slice(1)) ?? 0) + 1)
    const users = (name: string) => sources.filter(({ code }) => new RegExp(`[cC]lass(?:Name)?\\b[^\\n]*["'\`\\s]${name}["'\`\\s]`).test(code)).map(({ file }) => file)
    const shared = [...rules].filter(([, count]) => count > 1).map(([name]) => ({ name, files: users(name) })).filter(({ files }) => files.length > 1)
    expect(shared).toEqual([])
    expect(users('ssis-studio-run-bar')).toHaveLength(1)
  })
  it('keeps color literals out of styles.css and renderer code', () => {
    const found: string[] = []
    for (const { selector, property, value } of declarations) {
      const words = value.replace(/'[^']*'|"[^"]*"/g, '').toLowerCase().match(/[a-z-]+/g) ?? []
      const named = words.filter(word => namedColors.has(word))
      if (hexLiteral.test(value) || colorFunction.test(value) || named.length) found.push(`styles.css ${selector} { ${property}: ${value} }`)
    }
    // In code, named colors are looked for where styles are written: style properties and SVG/JSX color attributes.
    const styleValues = /\b(?:color|background\w*|border\w*|outline\w*|fill|stroke|boxShadow|accentColor|caretColor|textDecorationColor|stopColor)\s*[:=]\s*\{?\s*(['"`])((?:(?!\1).)*)\1/gi
    for (const { file, code } of sources) {
      for (const match of code.matchAll(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/g)) found.push(`${file}: ${match[0]}`)
      for (const match of code.matchAll(styleValues)) if ((match[2].toLowerCase().match(/[a-z]+/g) ?? []).some(word => namedColors.has(word))) found.push(`${file}: ${match[0]}`)
    }
    expect(found, 'Use var(--varia-*) and add a key to src/shared/theme/registry.ts instead:\n' + found.join('\n')).toEqual([])
  })
  it('refers only to registry keys, the font variables and the metric tokens', () => {
    const unknown = [...variablesIn(allCss), ...sources.flatMap(({ code }) => variablesIn(code))].filter(name => !keyByVariable.has(name) && !fontVariables.includes(name) && !metricNames.includes(name))
    expect(unknown).toEqual([])
  })
  it('defines only the font stacks and the metric tokens of metrics.ts, never a color key', () => {
    // Colors are set at runtime from the registry; the stylesheet defines the fixed font stacks and the metrics on :root,
    // and reduced motion (a root class) turns the transitions off there.
    const defined = stylesheetRules().flatMap(({ at, selector, declarations }) => declarations.filter(({ property }) => property.startsWith('--varia-')).map(({ property, value }) => ({ at: at.join(' '), selector, property, value })))
    const root = defined.filter(({ at, selector }) => !at && selector === ':root')
    expect(root.map(({ property }) => property)).toEqual([...fontVariables, ...metricNames])
    expect(Object.fromEntries(root.filter(({ property }) => metricNames.includes(property)).map(({ property, value }) => [property, value]))).toEqual(metrics)
    const reduced = defined.filter(({ at, selector }) => !at && selector === reducedMotionRoot)
    expect(Object.fromEntries(reduced.map(({ property, value }) => [property, value]))).toEqual(reducedMotionVariables())
    // The Comfortable density, once styles.css offers it, overrides exactly the bar and row heights.
    const comfortable = defined.filter(({ at, selector }) => !at && selector === ':root[data-density="comfortable"]')
    if (comfortable.length) expect(Object.fromEntries(comfortable.map(({ property, value }) => [property, value]))).toEqual(densityVariables('comfortable'))
    expect(defined.length).toBe(root.length + reduced.length + comfortable.length)
    // Metric names never meet a color key's variable (a key such as size.xs would be --varia-size-xs) or a font stack.
    expect(metricNames.filter(name => keyByVariable.has(name) || fontVariables.includes(name))).toEqual([])
  })
  it('uses every key the registry assigns to CSS, and no others', () => {
    const used = new Set(variablesIn(allCss).map(name => keyByVariable.get(name)).filter((key): key is ColorKey => !!key))
    const declared = colorKeys.filter(key => colorRegistry[key].consumers.includes('css'))
    expect(declared.filter(key => !used.has(key)), 'keys with consumer css that styles.css never uses').toEqual([])
    expect([...used].filter(key => !colorRegistry[key].consumers.includes('css')), 'keys used by styles.css without consumer css').toEqual([])
    const scripted = new Set(sources.flatMap(({ code }) => variablesIn(code)).map(name => keyByVariable.get(name)))
    for (const key of scripted) if (key) expect(colorRegistry[key].consumers, key).toContain('script')
  })
  it('drops the NULL tint on every toned live grid row, which the toned rows\' contrast pairs assume', () => {
    // contrast-pairs.ts checks resultsGrid.nullForeground over the row tone without resultsGrid.nullBackground: with the
    // tint stacked on a tone, NULL text falls below 4.5:1. Only the colour is dropped: the selection and search layers stay.
    const untinted = new Set(declarations.filter(({ property, value }) => property === 'background-color' && value === 'transparent').flatMap(({ selector }) => selector.split(',').map(part => part.trim().replace(/\s+/g, ' '))))
    expect(liveTones.filter(tone => !untinted.has(`.rg-row.tone-${tone} .rg-c.is-null`))).toEqual([])
  })
  it('overrides every Dockview theme color on the shell', () => {
    const dockview = readFileSync('node_modules/dockview-react/dist/styles/dockview.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const colorValue = (value: string) => !value.startsWith('var(') && (hexLiteral.test(value) || colorFunction.test(value) || (value.toLowerCase().match(/[a-z-]+/g) ?? []).some(word => namedColors.has(word) || word === 'transparent'))
    // Tab-group chips and unused floating-titlebar variables are excluded.
    const excluded = (name: string) => name.startsWith('--dv-tab-group-color-') || name.startsWith('--dv-floating-titlebar-')
    const themed = new Set([...dockview.matchAll(/(?:^|\})\s*\.dockview-theme-(?:dark|light)\s*\{([^{}]*)\}/g)].flatMap(([, body]) => [...body.matchAll(/(--dv-[a-z0-9-]+)\s*:\s*([^;]+);/g)])
      .filter(([, name, value]) => !excluded(name) && colorValue(value.trim())).map(([, name]) => name))
    expect(themed.size).toBeGreaterThan(20)
    const shell = declarations.filter(({ selector }) => selector === '.varia-dock.dockview-theme-dark, .varia-dock.dockview-theme-light')
    const overridden = new Set(shell.map(({ property }) => property))
    expect([...themed].filter(name => !overridden.has(name))).toEqual([])
    for (const { property, value } of shell) expect(variablesIn(value).length, `${property}: ${value}`).toBeGreaterThan(0)
    // Only sizes stay on the workbench element.
    const workbench = declarations.filter(({ selector }) => selector === '.dock-workbench')
    expect(workbench.map(({ property }) => property).sort()).toEqual(['--dv-paneview-header-height', '--dv-tab-font-size', '--dv-tabs-and-actions-container-height'])
  })
  it('matches the font stacks in fonts.ts and puts the Windows 11 fonts first, then the Windows 10 ones', () => {
    const root = new Map(declarations.filter(({ selector }) => selector === ':root').map(({ property, value }) => [property, value]))
    expect(root.get('--varia-font-ui')).toBe(uiFontFamily)
    expect(root.get('--varia-font-mono')).toBe(monoFontFamily)
    // The variable font's family for text sizes; Chromium does not match its bare name, 'Segoe UI Variable'.
    expect(uiFontFamily.startsWith("'Segoe UI Variable Text', 'Segoe UI', ")).toBe(true)
    expect(monoFontFamily.startsWith("'Cascadia Mono', Consolas, ")).toBe(true)
    expect(editorFontFamily.startsWith("'Cascadia Code', Consolas, ")).toBe(true)
    for (const stack of [uiFontFamily, monoFontFamily, editorFontFamily]) expect(stack).toMatch(/, (sans-serif|monospace)$/)
    const families = declarations.filter(({ property, value }) => /^font(-family)?$/.test(property) && !value.includes('var(--varia-font-') && value !== 'inherit')
    expect(families.map(({ selector, value }) => `${selector} { ${value} }`)).toEqual([])
  })
})
