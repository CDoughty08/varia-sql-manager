export interface DebListingEntry {
  mode: string
  path: string
}

export function parseDebListing(output: string): DebListingEntry[]
export function debListingProblems(output: string): string[]
export function debDesktopProblems(text: string): string[]
export function debMimeProblems(xml: string): string[]
export function debMaintainerScriptProblems(postinst: string, postrm: string): string[]
