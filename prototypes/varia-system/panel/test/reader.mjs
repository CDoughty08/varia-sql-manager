// The description is read from the compiled file as data, and the panel knows nothing but the description.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compiled, describe, extensions, here, work } from '../project.mjs'
import { check, runCases, same } from './cases.mjs'

const descriptions = () => Object.keys(extensions).map(name => JSON.parse(describe(compiled(name))))
/** The words of a text in their order, with batchSize as "batch size". */
const wordsOf = text => (text.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').toLowerCase().match(/[a-z]+/g) ?? []).join(' ')

await runCases({
  'the description says what the attributes say': () => {
    const file = join(here, 'test/WriteToSqlServer.json'), found = describe(compiled('SqlServer'))
    if (process.env.VARIA_PANEL_UPDATE) writeFileSync(file, found + '\n')
    same(JSON.parse(found), JSON.parse(readFileSync(file, 'utf8')))
  },
  'reading a description runs none of its code': () => {
    const file = compiled('Tripwire')
    check(JSON.parse(describe(file)).steps.length === 2, 'The steps were not read.')
    check(!existsSync(file + '.ran'), 'The code of the extension ran.')
  },
  'a description that names a missing method is refused': () => {
    // The name in the attribute is changed in the compiled file. The method keeps its own.
    const file = readFileSync(compiled('Parcels')), at = file.indexOf(Buffer.from('\x01\x00\x08Printers', 'latin1'))
    check(at > 0, 'The attribute was not found in the compiled file.')
    file.write('Printerz', at + 3, 'latin1')
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'Broken.dll'), file)
    let message = ''
    try { describe(join(work, 'Broken.dll')) } catch (error) { message = error.message }
    check(message.includes('names the method Printerz, but has no public static method with that name'), `It said: ${message}`)
  },
  'the code of the panel has no word about SQL Server or a step': () => {
    // What the steps are made of: their ids, labels, methods and the values of their choices.
    const steps = descriptions().flatMap(file => file.steps)
    const names = steps.flatMap(step => [step.id, step.name, ...step.views.flatMap(view => [view.method, view.name, view.language]), ...step.samples.flatMap(sample => [sample.method, sample.name]), ...step.settings.flatMap(item => [item.id, item.label, item.list, item.kind, item.section, item.describe?.method, item.button?.method, item.button?.name, ...(item.choices ?? []).flatMap(choice => [choice.value, choice.label])])]).filter(Boolean)
    const forbidden = new Set([...names.map(wordsOf), ...'sql server database schema dbo tsql merge truncate insert identity transaction batch lock primary foreign parcel printer'.split(' ')])
    // Names of one word that the panel needs itself: its kinds of controls, plain English, and words of the web and of JavaScript.
    for (const word of 'add c columns connection fields how is it json key keep label map mode name names never plaintext replace request small target template text what which'.split(' ')) forbidden.delete(word)
    for (const word of 'adjust code error file fill first folder format header item items lines missing none nothing path pipe rows second space stop tab utf windows'.split(' ')) forbidden.delete(word)
    // These are also plain English in a comment, or two names that stand side by side. As a name they would have another spelling.
    for (const words of ['at once', 'error row', 'for each']) forbidden.delete(words)
    const spelled = steps.flatMap(step => [step.name, step.id, step.id.split('.')[1]])
    const files = readdirSync(join(here, 'app'), { recursive: true }).filter(file => /\.(tsx?|mjs|cjs|css|html)$/.test(file))
    check(files.length > 12 && forbidden.size > 40, 'The files of the panel or the names of the steps were not found.')
    const found = files.flatMap(file => { const text = readFileSync(join(here, 'app', file), 'utf8'), words = ` ${wordsOf(text.replaceAll(/<\/?table>|\.sample-lines table/g, ''))} `; return [...[...forbidden].filter(name => words.includes(` ${name} `)), ...spelled.filter(name => text.includes(name))].map(name => `${file}: ${name}`) })
    same(found, [])
  }
})
