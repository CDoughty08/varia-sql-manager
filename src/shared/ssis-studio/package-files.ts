import { z } from 'zod'

/**
 * Guards saves against changes other programs made. An editor keeps the hash of the file version it was read from and
 * sends it back with its save; the backend refuses with `SSIS_FILE_CHANGED` when the file holds anything else, unless
 * only Varia itself wrote it since.
 */
export const ssisFileChangedCode = 'SSIS_FILE_CHANGED'

/** Shown when the user kept another program's version of the file, where nothing else says that the save did not happen. */
export const ssisNotSavedMessage = 'Not saved: the file was changed outside Varia SQL Manager.'

export const ssisPackageFileLimits = {
  /** Packages compared in one check. */
  maxFiles: 256,
  /** Versions of one package its editors can hold: the designer, its data flows, Variables and Properties. */
  maxKnownPerFile: 256
} as const

export const ssisFileSha256Schema = z.string().regex(/^[0-9a-f]{64}$/)

/** `unreadable`: the file exists but could not be opened, for example while another program holds it. */
export type SsisPackageFileState = 'unchanged' | 'changed' | 'missing' | 'unreadable'

export interface SsisCheckPackageFilesInput {
  readonly packages: readonly { readonly packageId: string; readonly known: readonly string[] }[]
}

export interface SsisPackageFileCheck {
  readonly packageId: string
  readonly state: SsisPackageFileState
  readonly fileSha256?: string
}

/** The file a refused save was for: a package, or a project connection manager's own `.conmgr`. */
export type SsisChangedFileRef =
  | { readonly packageId: string }
  | { readonly projectId: string; readonly connectionManagerId: string }

/** `fileSha256` is the version the user was asked about, so an overwrite never covers a later change. */
export interface SsisFileOverwriteAnswer {
  readonly answer: 'overwrite' | 'reload' | 'cancel'
  readonly fileSha256?: string
}

/** What came of a native editor's save when another program had changed the file. Only Overwrite saved the editor's changes. */
export interface SsisOutsideChange {
  readonly answer: SsisFileOverwriteAnswer['answer']
  /** The version in the file since: the one Varia wrote over the outside one, or the one left in place. */
  readonly fileSha256?: string
}

/** Whether the user kept another program's version, so nothing was written. */
export const keptOutsideVersion = (change: SsisOutsideChange | undefined): boolean => change !== undefined && change.answer !== 'overwrite'

export interface SsisPackageReloadPrompt {
  readonly packageId: string
  readonly dirty: boolean
  /** More changed packages follow, so the question offers Yes to All and No to All. */
  readonly more: boolean
}

export interface SsisStudioPackageFileMainMethods {
  'ssisStudio.checkPackageFiles': {
    params: { readonly files: readonly { readonly rootPath: string; readonly packagePath: string; readonly known: readonly string[] }[] }
    result: { readonly files: readonly { readonly state: SsisPackageFileState; readonly fileSha256?: string }[] }
  }
}

const opaqueId = z.uuid()

export const ssisCheckPackageFilesSchema = z.object({
  packages: z.array(z.object({
    packageId: opaqueId,
    known: z.array(ssisFileSha256Schema).max(ssisPackageFileLimits.maxKnownPerFile)
  }).strict()).max(ssisPackageFileLimits.maxFiles)
}).strict()

export const ssisChangedFileRefSchema = z.union([
  z.object({ packageId: opaqueId }).strict(),
  z.object({ projectId: opaqueId, connectionManagerId: z.string().min(1).max(512) }).strict()
])

export const ssisPackageReloadPromptSchema = z.object({
  packageId: opaqueId,
  dirty: z.boolean(),
  more: z.boolean()
}).strict()
