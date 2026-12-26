// The sample of a time that a busy machine would spoil: the middle of nine rounds of hashing 256 MB.
import { createHash } from 'node:crypto'

const data = Buffer.alloc(256 * 1024 * 1024, 'varia')
const times = Array.from({ length: 9 }, () => {
  const start = performance.now()
  createHash('sha256').update(data).digest()
  return performance.now() - start
}).sort((a, b) => a - b)
console.log(`SHA-256 of 256 MB: middle ${times[4].toFixed(0)} ms, longest ${times[8].toFixed(0)} ms`)
