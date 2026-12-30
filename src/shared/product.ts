import { z } from 'zod'
import { updateRepository } from './updates'

export const productName = 'Varia SQL Manager'
export const productAppId = 'com.varia.sqlmanager'
export const productDescription = 'A focused workspace for SQL Server and BigQuery.'
/** As LICENSE states them (tests/license.test.ts). */
export const productLicense = 'MIT License'
export const productCopyright = '© 2026 Cody Doughty'

const repositoryUrl = `https://github.com/${updateRepository.owner}/${updateRepository.repo}`
const productLinks = { project: repositoryUrl, issues: `${repositoryUrl}/issues/new` } as const
export const productLinkSchema = z.enum(['project', 'issues'])
export type ProductLink = z.infer<typeof productLinkSchema>

/** Main chooses the destination; the renderer can name only one of these product links. */
export function productLinkUrl(value: unknown): string { return productLinks[productLinkSchema.parse(value)] }

/** The license documents every package carries in its resources folder (electron-builder.yml), and their names in the source tree. */
const productDocuments = { license: { packaged: 'LICENSE.txt', source: 'LICENSE' }, notices: { packaged: 'THIRD-PARTY-NOTICES.txt', source: 'THIRD-PARTY-NOTICES.txt' } } as const
export const productDocumentSchema = z.enum(['license', 'notices'])
export type ProductDocument = z.infer<typeof productDocumentSchema>

/** Main chooses the file; the renderer can name only one of these documents, never a path. */
export function productDocumentFile(value: unknown, packaged: boolean): string { return productDocuments[productDocumentSchema.parse(value)][packaged ? 'packaged' : 'source'] }
