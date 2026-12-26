// Hands one file from phase to phase: made on Windows, passed on by the Mac, read back on Windows.
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const { VARIA_PROOF_FILES: files, VARIA_PROOF_OUT: out, VARIA_PROOF_SYSTEM: system } = process.env
const read = path => JSON.parse(readFileSync(join(files, path), 'utf8'))
const write = (name, value) => { writeFileSync(join(out, name), JSON.stringify(value)); console.log(`${system} wrote ${name}: ${JSON.stringify(value)}`) }

const steps = {
  make: () => write('made.json', { id: randomUUID(), systems: [system] }),
  'pass-on': () => {
    const made = read('1/windows/made.json')
    write('passed-on.json', { ...made, systems: [...made.systems, system] })
  },
  'read-back': () => {
    const made = read('1/windows/made.json'), passedOn = read('2/mac/passed-on.json')
    console.log(`${system} read ${JSON.stringify(passedOn)}`)
    if (passedOn.id !== made.id || passedOn.systems.join() !== 'windows,mac') throw new Error('This is not the file that Windows made and the Mac passed on.')
  }
}
steps[process.argv[2]]()
