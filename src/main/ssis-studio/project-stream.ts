import { createHash } from 'node:crypto'
import { ssisDiagnosticsLimits } from '../../shared/ssis-studio/diagnostics.ts'
import type { SsisStudioSessionService } from './session'

export interface ProjectStreamMetadata {
  readonly totalBytes: number
  readonly sha256: string
  readonly chunked: boolean
  readonly ispacBase64?: string | null
  readonly streamId?: string | null
  readonly chunkCount?: number | null
}

/**
 * Materializes an in-memory `.ispac` validation/execution/inspection project stream from
 * `Varia.Backend`, enforcing the 64 MiB cumulative byte cap, verifying SHA-256 integrity,
 * issuing a best-effort `abort: true` on any mid-stream error so the backend zeroes remaining
 * buffered bytes, and zeroing every intermediate chunk buffer in `finally`.
 */
export async function materializeProjectStream(
  invokeBackend: SsisStudioSessionService['invokeBackend'],
  meta: ProjectStreamMetadata,
  requestId?: string,
  assertCurrent?: () => void
): Promise<Buffer> {
  if (meta.totalBytes <= 0 || meta.totalBytes > ssisDiagnosticsLimits.maxStreamBytes) {
    throw new Error('In-memory validation project stream exceeds the 64 MiB limit.')
  }

  let assembled: Buffer
  if (!meta.chunked) {
    assertCurrent?.()
    if (!meta.ispacBase64) throw new Error('Validation project stream response was empty.')
    assembled = Buffer.from(meta.ispacBase64, 'base64')
  } else {
    const streamId = meta.streamId
    const chunkCount = meta.chunkCount ?? 0
    if (!streamId || chunkCount <= 0) {
      throw new Error('Chunked validation project stream metadata was incomplete.')
    }

    const chunks: Buffer[] = []
    let collected = 0
    try {
      for (let i = 0; i < chunkCount; i++) {
        // Keep cancellation inside the abort/zeroization path, including before the first read.
        assertCurrent?.()
        const chunk = await invokeBackend('ssisStudio.diagnostics.readValidationProjectStreamChunk', {
          streamId,
          chunkIndex: i
        }, requestId)
        const buf = Buffer.from(chunk.dataBase64, 'base64')
        collected += buf.byteLength
        if (collected > ssisDiagnosticsLimits.maxStreamBytes) {
          buf.fill(0)
          throw new Error('Chunked validation project stream exceeded the 64 MiB limit.')
        }
        chunks.push(buf)
      }
      assembled = Buffer.concat(chunks, collected)
    } catch (error) {
      await invokeBackend('ssisStudio.diagnostics.readValidationProjectStreamChunk', {
        streamId,
        chunkIndex: 0,
        abort: true
      }).catch(() => {})
      throw error
    } finally {
      for (const buf of chunks) buf.fill(0)
    }
  }

  const digest = createHash('sha256').update(assembled).digest('hex')
  if (assembled.byteLength !== meta.totalBytes || digest !== meta.sha256.toLowerCase()) {
    assembled.fill(0)
    throw new Error('In-memory validation project stream integrity verification failed.')
  }
  return assembled
}
