import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { mbPerSecond, record } from './harness'

// Cross-platform Tier B SSIS Script Proxy benchmark:
// 1. Measures deterministic 10,000-row binary batch encoding/decoding throughput (runs on Linux, macOS, and Windows).
// 2. On Windows (`process.platform === 'win32'`), exercises the net472 ScriptProxyShim secured Named Pipe harness.
// Intentionally report-only (no Linux-enforced floor in tests/bench/floors.json).

const FRAME_MAGIC = 0x42505356 // 'V','S','P','B'
const BATCH_SIZE = 10_000
const BATCH_COUNT = 10

/** Reference TypeScript twin of the deterministic VSPB binary batch header + NULL-bitmap + 4-column payload (for cross-platform bench). */
function encodeSampleBatch(rowCount: number, baseId: number): Buffer {
  // 4 columns: DT_I4 (4B), DT_WSTR (len + UTF-16), DT_NUMERIC (16B), DT_BOOL (1B) + 12B routing + 1B NULL bitmap
  const rowBytesEst = 12 + 1 + 4 + 4 + 32 + 16 + 1
  const buf = Buffer.allocUnsafe(32 + rowCount * rowBytesEst)
  let off = 0
  buf.writeUInt32LE(FRAME_MAGIC, off); off += 4
  buf.writeUInt8(1, off); off += 1 // version
  buf.writeUInt8(6, off); off += 1 // BatchInput
  buf.writeUInt16LE(0, off); off += 2 // flags
  const lenOff = off; off += 4
  buf.writeUInt8(1, off); off += 1 // batch version
  buf.writeUInt8(0, off); off += 1 // endOfRowset
  buf.writeInt32LE(4, off); off += 4 // columnCount
  buf.writeInt32LE(rowCount, off); off += 4

  for (let i = 0; i < rowCount; i++) {
    const id = baseId + i
    buf.writeInt32LE(0, off); off += 4 // directedOutputId
    buf.writeInt32LE(0, off); off += 4 // errorCode
    buf.writeInt32LE(0, off); off += 4 // errorColumn
    const isNullFlag = (i % 5) === 0 ? 0x08 : 0x00 // col 3 NULL every 5th row
    buf.writeUInt8(isNullFlag, off); off += 1
    buf.writeInt32LE(id, off); off += 4
    const text = `Cust-${String(id).padStart(7, '0')}`
    const strBytes = Buffer.byteLength(text, 'utf16le')
    buf.writeInt32LE(strBytes, off); off += 4
    buf.write(text, off, 'utf16le'); off += strBytes
    buf.writeInt32LE(id * 125, off); off += 4
    buf.writeInt32LE(0, off); off += 4
    buf.writeInt32LE(0, off); off += 4
    buf.writeInt32LE(0x00020000, off); off += 4 // scale 2
    if (!isNullFlag) {
      buf.writeUInt8(i & 1, off); off += 1
    }
  }
  buf.writeInt32LE(off - (lenOff + 4), lenOff)
  return buf.subarray(0, off)
}

function decodeSampleBatch(frame: Buffer): { rows: number; sumIds: number } {
  expect(frame.readUInt32LE(0)).toBe(FRAME_MAGIC)
  const payloadLen = frame.readInt32LE(8)
  expect(payloadLen).toBe(frame.length - 12)
  let off = 14
  const colCount = frame.readInt32LE(off); off += 4
  const rowCount = frame.readInt32LE(off); off += 4
  expect(colCount).toBe(4)

  let sumIds = 0
  for (let i = 0; i < rowCount; i++) {
    off += 12 // routing + error
    const nullMask = frame.readUInt8(off); off += 1
    sumIds += frame.readInt32LE(off); off += 4
    const strLen = frame.readInt32LE(off); off += 4
    off += strLen
    off += 16 // decimal
    if ((nullMask & 0x08) === 0) off += 1
  }
  return { rows: rowCount, sumIds }
}

describe('SSIS Tier B Script Proxy benchmarks', () => {
  it('encodes and decodes 100,000 rows across 10 x 10,000-row batches deterministically', () => {
    // Warm-up
    const warm = encodeSampleBatch(1000, 0)
    expect(decodeSampleBatch(warm).rows).toBe(1000)

    let totalBytes = 0
    let totalRows = 0
    const started = performance.now()
    for (let b = 0; b < BATCH_COUNT; b++) {
      const encoded = encodeSampleBatch(BATCH_SIZE, b * BATCH_SIZE)
      totalBytes += encoded.byteLength
      const decoded = decodeSampleBatch(encoded)
      totalRows += decoded.rows
    }
    const elapsedMs = performance.now() - started
    expect(totalRows).toBe(BATCH_SIZE * BATCH_COUNT)

    record(
      {
        id: 'node.ssisProxy.batchCodecRowsPerSecond',
        value: totalRows / (elapsedMs / 1000),
        unit: 'rows/s',
        detail: `${totalRows.toLocaleString('en-US')} rows across ${BATCH_COUNT} x ${BATCH_SIZE}-row VSPB batches`
      },
      {
        id: 'node.ssisProxy.batchCodecMbPerSecond',
        value: mbPerSecond(totalBytes, elapsedMs),
        unit: 'MB/s',
        detail: `${(totalBytes / 1e6).toFixed(2)} MB in ${elapsedMs.toFixed(1)} ms`
      }
    )
  })

  it.skipIf(process.platform !== 'win32')('runs the Windows net472 ScriptProxyShim secured Named Pipe harness', () => {
    const exe = resolve('backend/Varia.SsisHost.Tests/bin/Release/net48/Varia.SsisHost.Tests.exe')
    if (!existsSync(exe)) {
      return
    }
    const started = performance.now()
    const run = spawnSync(exe, [], { encoding: 'utf8', timeout: 60_000 })
    const elapsedMs = performance.now() - started
    expect(run.status, run.stderr || run.stdout).toBe(0)
    expect(run.stdout).toContain('Tier B net472 ScriptProxyShim')
    record({
      id: 'node.ssisProxy.winNet472PipeHarnessMs',
      value: elapsedMs,
      unit: 'ms',
      detail: 'Windows net472 ScriptProxyShim PipeSecurity + JobObject + 22,500-row secured pipe suite'
    })
  })
})
