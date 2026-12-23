// Shared DTOs and strict Zod schemas for Phase 8B-3 Tier 2 Remote WinForms Escape Hatch:
// Tier 2A (Embedded GDI+ PNG-Tile Window Stream <= 192 KiB) & Tier 2B (Verified Windows Server RDS RemoteApp Handoff).
// Erasable TypeScript so Node type stripping can import it directly in tests.
import { z } from 'zod'
import type { SsisOutsideChangeAnswer } from './package-files.ts'
import type { SsisRemoteWinFormsMode } from './portability.ts'

export const ssisRemoteWinFormsLimits = {
  maxSessionIdChars: 128,
  maxClipboardChars: 256 * 1024,
  maxTextInputChars: 4096,
  minViewportWidth: 320,
  maxViewportWidth: 3840,
  minViewportHeight: 240,
  maxViewportHeight: 2160,
  maxFrameEventBytes: 192 * 1024
} as const

export interface SsisRemoteWinFormsTile {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly format: 'png' | 'jpeg'
  readonly dataBase64: string
}

export type SsisRemoteWinFormsEvent =
  | {
      readonly type: 'winforms.sessionReady'
      readonly sessionId: string
      readonly mode: SsisRemoteWinFormsMode
      readonly targetLabel: string
      readonly targetName: string
      readonly width: number
      readonly height: number
      readonly dpi: number
      readonly dpiScale: number
      readonly virtualOriginX: number
      readonly virtualOriginY: number
      readonly hostDesktopVisibleWarning: string
    }
  | {
      readonly type: 'winforms.frame'
      readonly sessionId: string
      readonly seq: number
      readonly fullFrame: boolean
      readonly width: number
      readonly height: number
      readonly dpi: number
      readonly dpiScale: number
      readonly virtualOriginX: number
      readonly virtualOriginY: number
      readonly tiles: readonly SsisRemoteWinFormsTile[]
    }
  | {
      readonly type: 'winforms.desktopLocked'
      readonly sessionId: string
      readonly reason: string
    }
  | {
      readonly type: 'winforms.remoteAppLaunched'
      readonly sessionId: string
      readonly rdpHost: string
      readonly rdpPort: number
      readonly remoteAppAlias: string
      readonly expiresAtUtc: string
      readonly clientCommand: string
    }
  | {
      readonly type: 'winforms.sessionClosed'
      readonly sessionId: string
      readonly changed: boolean
      readonly cancelled: boolean
      readonly dialogResult: string
      readonly message?: string
      readonly error?: string
    }

export interface SsisRemoteWinFormsOpenResult {
  readonly supported: boolean
  readonly sessionId: string
  readonly mode: SsisRemoteWinFormsMode
  readonly targetId: string
  readonly targetLabel: string
  readonly changed: boolean
  readonly cancelled: boolean
  readonly dialogResult: string
  readonly executableCount?: number
  /** The editor's changes were not saved, because the user kept another program's version of the file. */
  readonly outsideChange?: SsisOutsideChangeAnswer
  readonly warnings?: readonly string[]
  readonly errors?: readonly string[]
  readonly message?: string
  readonly code?: string
}

export interface SsisRemoteWinFormsInputResult {
  readonly accepted: boolean
  readonly active: boolean
  readonly screenX?: number
  readonly screenY?: number
}

export interface SsisRemoteWinFormsClipboardResult {
  readonly ok: boolean
  readonly active: boolean
  readonly action: 'get' | 'set'
  readonly text?: string
  readonly truncated?: boolean
}

export interface SsisRemoteWinFormsResizeResult {
  readonly resized: boolean
  readonly active: boolean
  readonly width: number
  readonly height: number
}

export const ssisRemoteWinFormsOpenSchema = z.object({
  sessionId: z.string().min(1).max(ssisRemoteWinFormsLimits.maxSessionIdChars).optional(),
  packageId: z.string().min(1).max(256),
  targetKind: z.enum(['task', 'component']),
  taskId: z.string().min(1).max(260).optional(),
  taskRefId: z.string().min(1).max(4096).optional(),
  taskName: z.string().min(1).max(260).optional(),
  componentId: z.string().min(1).max(260).optional(),
  componentName: z.string().min(1).max(260).optional(),
  targetId: z.string().min(1).max(128).optional(),
  mode: z.enum(['auto', 'embedded-stream', 'rdp-remoteapp']),
  cleanGitMode: z.boolean().optional(),
  viewportWidth: z.number().int().min(ssisRemoteWinFormsLimits.minViewportWidth).max(ssisRemoteWinFormsLimits.maxViewportWidth).optional(),
  viewportHeight: z.number().int().min(ssisRemoteWinFormsLimits.minViewportHeight).max(ssisRemoteWinFormsLimits.maxViewportHeight).optional(),
  clientDpiScale: z.number().min(0.25).max(4.0).optional()
}).strict()

export const ssisRemoteWinFormsInputSchema = z.object({
  sessionId: z.string().min(1).max(ssisRemoteWinFormsLimits.maxSessionIdChars),
  kind: z.enum(['mouseMove', 'mouseDown', 'mouseUp', 'mouseWheel', 'keyDown', 'keyUp', 'textInput']),
  x: z.number().min(-32768).max(32768).optional(),
  y: z.number().min(-32768).max(32768).optional(),
  button: z.enum(['left', 'right', 'middle']).optional(),
  deltaY: z.number().int().min(-10000).max(10000).optional(),
  keyCode: z.number().int().min(0).max(0xffff).optional(),
  text: z.string().max(ssisRemoteWinFormsLimits.maxTextInputChars).optional(),
  ctrl: z.boolean().optional(),
  alt: z.boolean().optional(),
  shift: z.boolean().optional()
}).strict()

export const ssisRemoteWinFormsClipboardSchema = z.object({
  sessionId: z.string().min(1).max(ssisRemoteWinFormsLimits.maxSessionIdChars),
  action: z.enum(['get', 'set']),
  text: z.string().max(ssisRemoteWinFormsLimits.maxClipboardChars).optional()
}).strict()

export const ssisRemoteWinFormsResizeSchema = z.object({
  sessionId: z.string().min(1).max(ssisRemoteWinFormsLimits.maxSessionIdChars),
  width: z.number().int().min(ssisRemoteWinFormsLimits.minViewportWidth).max(ssisRemoteWinFormsLimits.maxViewportWidth),
  height: z.number().int().min(ssisRemoteWinFormsLimits.minViewportHeight).max(ssisRemoteWinFormsLimits.maxViewportHeight)
}).strict()

export const ssisRemoteWinFormsCancelSchema = z.object({
  sessionId: z.string().min(1).max(ssisRemoteWinFormsLimits.maxSessionIdChars)
}).strict()

export type SsisRemoteWinFormsOpenInput = z.infer<typeof ssisRemoteWinFormsOpenSchema>
export type SsisRemoteWinFormsInputCommand = z.infer<typeof ssisRemoteWinFormsInputSchema>
export type SsisRemoteWinFormsClipboardInput = z.infer<typeof ssisRemoteWinFormsClipboardSchema>
export type SsisRemoteWinFormsResizeInput = z.infer<typeof ssisRemoteWinFormsResizeSchema>
export type SsisRemoteWinFormsCancelInput = z.infer<typeof ssisRemoteWinFormsCancelSchema>
